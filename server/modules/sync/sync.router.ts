// server/modules/sync/sync.router.ts
// Enterprise Synchronization REST Router for Phase 8.3

import { Router, Request, Response } from "express";
import { authenticateToken, AuthenticatedRequest } from "../../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../../middleware/tenant.middleware.js";
import { SyncChangelogService } from "./sync-changelog.service.js";
import { DeviceService } from "./device.service.js";
import { SyncConflictService } from "./sync-conflict.service.js";
import { SyncAuditService } from "./sync-audit.service.js";
import { SyncMetricsService } from "./sync-metrics.service.js";
import { SyncFinancialIntegrityService } from "./sync-financial-integrity.service.js";
import { CompensatingTransactionService } from "./compensating-transaction.service.js";
import { SyncEnvelope, SyncPullRequest, SYNC_PROTOCOL_VERSION } from "./sync.types.js";
import { prisma } from "../../database/prisma.js";
import { AuthorizationService } from "../../services/rbac/authorization.service.js";

export const syncRouter = Router();

// Apply authentication and tenant isolation context middleware
syncRouter.use(authenticateToken);
syncRouter.use(tenantContextMiddleware);

const resolveExplicitBranchId = (req: Request): string | undefined => {
  const candidate = req.body?.branchId ?? req.query?.branchId ?? req.headers["x-branch-id"];
  if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  // The branch claim was already validated by tenantContextMiddleware.
  return (req as AuthenticatedRequest).user?.branchId?.trim() || undefined;
};

const requireSyncPermission = (
  permissionKey: string,
  options: { tenantWidePermissionKey?: string; requireBranch?: boolean } = {}
) => async (req: Request, res: Response, next: () => void): Promise<void> => {
  const actor = (req as AuthenticatedRequest).user;
  if (!actor?.userId || !actor.tenantId || actor.tenantId === "default-tenant" || actor.tenantId === "TEN-DEV-001") {
    res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
    return;
  }
  const branchId = resolveExplicitBranchId(req);
  if (options.requireBranch && !branchId) {
    res.status(400).json({ success: false, error: "TRUSTED_BRANCH_CONTEXT_REQUIRED" });
    return;
  }
  try {
    const userContext = { userId: actor.userId, tenantId: actor.tenantId, role: actor.role };
    const permissionContext = branchId
      ? { tenantId: actor.tenantId, branchId, allowCrossBranchSync: true, bypassCache: true }
      : { tenantId: actor.tenantId, bypassCache: true };
    const permissionAllowed = await AuthorizationService.can(userContext, permissionKey, permissionContext);
    let scopeAllowed = true;
    if (!branchId && options.tenantWidePermissionKey) {
      scopeAllowed = await AuthorizationService.can(
        userContext,
        options.tenantWidePermissionKey,
        { tenantId: actor.tenantId, bypassCache: true },
      );
    }
    const allowed = permissionAllowed && scopeAllowed;
    if (!allowed) {
      res.status(403).json({
        success: false,
        error: "SYNC_PERMISSION_DENIED",
        requiredPermission: !branchId && options.tenantWidePermissionKey
          ? `${permissionKey} + ${options.tenantWidePermissionKey}`
          : permissionKey,
      });
      return;
    }
    next();
  } catch {
    res.status(503).json({ success: false, error: "SYNC_AUTHORIZATION_UNAVAILABLE" });
  }
};

/**
 * GET /status (or /api/v1/sync/status)
 * Dynamic health and pipeline diagnostics for the synchronization engine.
 */
syncRouter.get("/status", requireSyncPermission("sync.view", { tenantWidePermissionKey: "sync.all_branches" }), async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId;
    if (!tenantId || tenantId === "default-tenant" || tenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const branchId = resolveExplicitBranchId(req);
    const canViewAllBranches = await AuthorizationService.can(
      { userId: authReq.user?.userId || "", tenantId, role: authReq.user?.role },
      "sync.all_branches",
      { tenantId, bypassCache: true },
    );
    if (!branchId && !canViewAllBranches) {
      res.status(403).json({ success: false, error: "TRUSTED_BRANCH_CONTEXT_REQUIRED" });
      return;
    }
    const scopedBranchId = canViewAllBranches ? undefined : branchId;
    const currentCursor = SyncChangelogService.getCurrentCursor();
    const openConflicts = SyncConflictService.getConflicts(tenantId, scopedBranchId).length;
    const metrics = SyncMetricsService.getMetrics(tenantId, scopedBranchId);

    res.status(200).json({
      status: "healthy",
      protocolVersion: SYNC_PROTOCOL_VERSION,
      timestamp: Date.now(),
      tenantId,
      connections: {
        database: prisma.isConnected && prisma.isConnected() ? "CONNECTED" : "FALLBACK",
        syncQueue: "ACTIVE",
        changeLog: "ACTIVE"
      },
      metrics: {
        currentCursor,
        openConflicts,
        systemLatency: "OK",
        mutationsProcessed: metrics.mutationsProcessed,
        duplicatesCount: metrics.duplicatesCount,
        conflictsCount: metrics.conflictsCount,
        lastSuccessfulSync: metrics.lastSuccessfulSync
      }
    });
  } catch (error: any) {
    res.status(500).json({ status: "error", error: error.message });
  }
});

/**
 * GET /metrics
 * Structured synchronization metrics and observability
 */
syncRouter.get("/metrics", requireSyncPermission("sync.view", { tenantWidePermissionKey: "sync.all_branches" }), async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId;
    if (!tenantId || tenantId === "default-tenant" || tenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const branchId = resolveExplicitBranchId(req);
    const canViewAllBranches = await AuthorizationService.can(
      { userId: authReq.user?.userId || "", tenantId, role: authReq.user?.role },
      "sync.all_branches",
      { tenantId, bypassCache: true },
    );
    if (!branchId && !canViewAllBranches) {
      res.status(403).json({ success: false, error: "TRUSTED_BRANCH_CONTEXT_REQUIRED" });
      return;
    }
    const snapshot = SyncMetricsService.getMetrics(tenantId, canViewAllBranches ? undefined : branchId);

    res.status(200).json({
      success: true,
      data: snapshot
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /push (or /api/v1/sync/push)
 * Batch processing of mutations with strict tenant, branch, device, idempotency, and RBAC enforcement.
 */
syncRouter.post("/push", async (req: Request, res: Response): Promise<void> => {
  const startTime = Date.now();
  const authReq = req as AuthenticatedRequest;
  const authenticatedTenantId = authReq.user?.tenantId;
  if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
     res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
     return;
  }
  const authenticatedUserId = authReq.user?.userId;

if (!authenticatedUserId) {
  res.status(403).json({
    success: false,
    error: "TRUSTED_USER_CONTEXT_REQUIRED"
  });
  return;
}
  const authenticatedUserRole = authReq.user?.role as string | undefined;

  try {
    const rawBody = req.body || {};
    const rawBytes = JSON.stringify(rawBody).length;

    // Normalize into SyncEnvelope structure
    const envelope: SyncEnvelope = {
      tenantId: authenticatedTenantId,
      branchId:
        (typeof rawBody.branchId === "string" && rawBody.branchId.trim()
          ? rawBody.branchId.trim()
          : typeof req.headers["x-branch-id"] === "string"
            ? req.headers["x-branch-id"].trim()
            : authReq.user?.branchId?.trim()) || undefined,
      userId: authenticatedUserId,
      deviceId: rawBody.deviceId || (req.headers["x-device-id"] as string) || "unidentified-device",
      idempotencyKey: rawBody.idempotencyKey || (req.headers["idempotency-key"] as string),
      timestamp: rawBody.timestamp || Date.now(),
      schemaVersion: rawBody.schemaVersion || SYNC_PROTOCOL_VERSION,
      clientVersion: rawBody.clientVersion || "8.3.0",
      mutations: Array.isArray(rawBody.mutations) ? rawBody.mutations : []
    };

    // Load the mutation processor only for push requests; status, pull, and device routes do not need it.
    const processorImportStartedAt = Date.now();
    if (process.env.NODE_ENV === "test") {
      const memory = process.memoryUsage();
      console.info("[Sync Push] Before SyncProcessorService import (MB):", {
        rss: Math.round(memory.rss / 1024 / 1024),
        heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotal: Math.round(memory.heapTotal / 1024 / 1024),
      });
    }
    const { SyncProcessorService } = await import("./sync-processor.service.js");
    if (process.env.NODE_ENV === "test") {
      const memory = process.memoryUsage();
      console.info("[Sync Push] After SyncProcessorService import (MB):", {
        elapsedMs: Date.now() - processorImportStartedAt,
        rss: Math.round(memory.rss / 1024 / 1024),
        heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotal: Math.round(memory.heapTotal / 1024 / 1024),
      });
    }
    const response = await SyncProcessorService.processBatch({
      envelope,
      authenticatedTenantId,
      authenticatedUserId,
      authenticatedUserRole
    });

    const durationMs = Date.now() - startTime;
    SyncMetricsService.recordPushMetrics({
      tenantId: authenticatedTenantId,
      branchId: envelope.branchId,
      durationMs,
      processedCount: response.processedCount,
      failedCount: response.summary.rejected.length + response.summary.unauthorized.length,
      duplicateCount: response.summary.duplicates.length,
      conflictCount: response.summary.conflicts.length,
      payloadBytes: rawBytes,
      success: response.success
    });

    const forbiddenResultCodes = new Set([
      "BRANCH_MEMBERSHIP_REQUIRED",
      "DEVICE_BRANCH_MISMATCH",
      "DELETION_OF_POSTED_DOCUMENT_FORBIDDEN",
      "PERMISSION_DENIED"
    ]);
    const hasForbiddenResult =
      forbiddenResultCodes.has(response.errorCode || "") ||
      response.results.some((result) => forbiddenResultCodes.has(result.errorCode || "")) ||
      response.summary.unauthorized.length > 0;

    res.status(response.success ? 200 : hasForbiddenResult ? 403 : 400).json(response);
  } catch (error: any) {
    const durationMs = Date.now() - startTime;
    SyncMetricsService.recordPushMetrics({
      tenantId: authenticatedTenantId,
      durationMs,
      processedCount: 0,
      failedCount: 1,
      duplicateCount: 0,
      conflictCount: 0,
      payloadBytes: 0,
      success: false,
      error: error.message
    });

    res.status(500).json({
      success: false,
      error: error.message || "Internal sync processing error"
    });
  }
});

/**
 * POST /pull & GET /pull
 * Incremental, cursor-based delta synchronization pulling downstream updates isolated by tenant & branch.
 */
const handlePull = async (req: Request, res: Response): Promise<void> => {
  const startTime = Date.now();
  const authReq = req as AuthenticatedRequest;
  const authenticatedTenantId = authReq.user?.tenantId;
  if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
     res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
     return;
  }

  try {
    const bodyOrQuery = req.method === "GET" ? req.query : req.body;
    const pullRequest: SyncPullRequest = {
      cursor: bodyOrQuery.cursor,
      batchSize: bodyOrQuery.batchSize ? parseInt(String(bodyOrQuery.batchSize), 10) : 100,
      entities: bodyOrQuery.entities ? (Array.isArray(bodyOrQuery.entities) ? bodyOrQuery.entities : [String(bodyOrQuery.entities)]) : undefined,
      lastSyncTimestamp: bodyOrQuery.lastSyncTimestamp,
      branchId: bodyOrQuery.branchId || (req.headers["x-branch-id"] as string) || authReq.user?.branchId || null,
      tenantId: authenticatedTenantId
    };

    // 1. Fetch from changelog service with strict tenant and branch isolation
    const changelogDelta = await SyncChangelogService.getChangesSince({
      tenantId: authenticatedTenantId,
      branchId: pullRequest.branchId,
      cursor: pullRequest.cursor,
      batchSize: pullRequest.batchSize,
      entities: pullRequest.entities
    });

    // 2. Also fetch updated products and invoices from Prisma if DB connected
    let dbProducts: any[] = [];
    let dbInvoices: any[] = [];

    if (prisma.isConnected && prisma.isConnected()) {
      const sinceTime = pullRequest.lastSyncTimestamp ? new Date(pullRequest.lastSyncTimestamp) : new Date(0);

      const productWhere: any = { updatedAt: { gt: sinceTime }, tenantId: authenticatedTenantId };
      const invoiceWhere: any = { createdAt: { gt: sinceTime }, tenantId: authenticatedTenantId };
      if (pullRequest.branchId) {
        invoiceWhere.branchId = pullRequest.branchId;
      }

      dbProducts = await prisma.product.findMany({ where: productWhere, take: 50 }).catch(() => []);
      dbInvoices = await prisma.invoice.findMany({ where: invoiceWhere, take: 50 }).catch(() => []);
    }

    await SyncAuditService.logEvent({
      tenantId: authenticatedTenantId,
      branchId: pullRequest.branchId,
      userId: authReq.user?.userId,
      deviceId: req.headers["x-device-id"] as string,
      operation: "SYNC_PULL",
      result: "SUCCESS",
      metadata: {
        cursor: pullRequest.cursor,
        nextCursor: changelogDelta.nextCursor,
        returnedChangesCount: changelogDelta.changes.length
      }
    });

    const responsePayload = {
      success: true,
      tenantId: authenticatedTenantId,
      branchId: pullRequest.branchId,
      cursor: changelogDelta.cursor,
      nextCursor: changelogDelta.nextCursor,
      hasMore: changelogDelta.hasMore,
      serverTimestamp: Date.now(),
      changes: changelogDelta.changes,
      delta: {
        products: dbProducts,
        invoices: dbInvoices
      }
    };

    const durationMs = Date.now() - startTime;
    SyncMetricsService.recordPullMetrics({
      tenantId: authenticatedTenantId,
      branchId: pullRequest.branchId || undefined,
      durationMs,
      changesReturned: changelogDelta.changes.length,
      responseBytes: JSON.stringify(responsePayload).length,
      success: true
    });

    res.status(200).json(responsePayload);
  } catch (error: any) {
    const durationMs = Date.now() - startTime;
    SyncMetricsService.recordPullMetrics({
      tenantId: authenticatedTenantId,
      durationMs,
      changesReturned: 0,
      responseBytes: 0,
      success: false,
      error: error.message
    });

    res.status(500).json({ success: false, error: error.message });
  }
};

syncRouter.post("/pull", requireSyncPermission("sync.view", { tenantWidePermissionKey: "sync.all_branches" }), handlePull);
syncRouter.get("/pull", requireSyncPermission("sync.view", { tenantWidePermissionKey: "sync.all_branches" }), handlePull);

/**
 * POST /device/register
 * Secure Device Registration Endpoint
 */
syncRouter.post("/device/register", requireSyncPermission("sync.configure", { requireBranch: true }), async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const authenticatedTenantId = authReq.user?.tenantId;
    if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const authenticatedUserId = authReq.user?.userId || "system";

    const { deviceId, deviceName, appVersion, schemaVersion } = req.body;
    const branchId = typeof req.body?.branchId === "string" && req.body.branchId.trim()
      ? req.body.branchId.trim()
      : authReq.user?.branchId?.trim();

    if (!deviceId) {
      res.status(400).json({ success: false, error: "deviceId is required for device registration." });
      return;
    }

    const device = await DeviceService.registerDevice({
      deviceId,
      deviceName: deviceName || "POS Terminal",
      tenantId: authenticatedTenantId,
      branchId: branchId,
      userId: authenticatedUserId,
      appVersion: appVersion || "8.3.0",
      schemaVersion: schemaVersion || SYNC_PROTOCOL_VERSION
    });

    await SyncAuditService.logEvent({
      tenantId: authenticatedTenantId,
      branchId,
      userId: authenticatedUserId,
      deviceId,
      operation: "DEVICE_REGISTERED",
      result: "SUCCESS",
      metadata: { deviceName, appVersion }
    });

    res.status(200).json({
      success: true,
      data: device
    });
  } catch (error: any) {
    const code = String(error?.message || "DEVICE_REGISTRATION_FAILED");
    const status = code === "DEVICE_REGISTRATION_DATABASE_UNAVAILABLE" || code === "DEVICE_AUTHORITY_UNAVAILABLE"
      ? 503
      : code.startsWith("DEVICE_ID_") || code === "DEVICE_BRANCH_CONFLICT" || code === "DEVICE_ID_CONFLICT"
        ? 409
        : code === "DEVICE_REVOKED" || code === "DEVICE_SUSPENDED"
          ? 403
          : 500;
    res.status(status).json({ success: false, error: code });
  }
});

/**
 * POST /device/revoke
 * Endpoint to revoke or disable a compromised/lost device
 */
syncRouter.post("/device/revoke", async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const authenticatedTenantId = authReq.user?.tenantId;
    if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const { deviceId, reason } = req.body;

    if (!deviceId) {
      res.status(400).json({ success: false, error: "deviceId is required for device revocation." });
      return;
    }

    const device = await prisma.deviceRegistration.findFirst({
      where: { tenantId: authenticatedTenantId, deviceId },
      select: { branchId: true },
    });
    if (!device) {
      res.status(404).json({ success: false, error: "DEVICE_NOT_FOUND" });
      return;
    }
    const canRevokeDevice = await AuthorizationService.can(
      { userId: authReq.user?.userId || "", tenantId: authenticatedTenantId, role: authReq.user?.role },
      "sync.configure",
      { tenantId: authenticatedTenantId, ...(device.branchId ? { branchId: device.branchId } : {}), allowCrossBranchSync: true, bypassCache: true },
    );
    if (!canRevokeDevice) {
      res.status(403).json({ success: false, error: "SYNC_DEVICE_BRANCH_FORBIDDEN" });
      return;
    }

    const updated = await DeviceService.updateDeviceStatus(
      authenticatedTenantId,
      deviceId,
      "REVOKED",
      reason || "Security Revocation",
      device.branchId,
    );
    if (!updated) {
      res.status(404).json({ success: false, error: "DEVICE_NOT_FOUND" });
      return;
    }

    await SyncAuditService.logEvent({
      tenantId: authenticatedTenantId,
      branchId: device.branchId || undefined,
      userId: authReq.user?.userId,
      deviceId,
      operation: "DEVICE_REVOKED",
      result: "SUCCESS",
      error: reason,
      metadata: { newStatus: "REVOKED" }
    });

    res.status(200).json({
      success: true,
      message: `Device [${deviceId}] successfully revoked.`,
      data: updated
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /device/:deviceId/status
 * Check device registration and authorization status
 */
syncRouter.get("/device/:deviceId/status", async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const authenticatedTenantId = authReq.user?.tenantId;
    if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const deviceId = req.params.deviceId || "";
    const device = await prisma.deviceRegistration.findFirst({
      where: { tenantId: authenticatedTenantId, deviceId },
      select: { branchId: true },
    });
    if (!device) {
      res.status(404).json({ success: false, error: "DEVICE_NOT_FOUND" });
      return;
    }
    const canViewDevice = await AuthorizationService.can(
      { userId: authReq.user?.userId || "", tenantId: authenticatedTenantId, role: authReq.user?.role },
      "sync.view",
      { tenantId: authenticatedTenantId, ...(device.branchId ? { branchId: device.branchId } : {}), allowCrossBranchSync: true, bypassCache: true },
    );
    if (!canViewDevice) {
      res.status(403).json({ success: false, error: "SYNC_DEVICE_BRANCH_FORBIDDEN" });
      return;
    }

    const verification = await DeviceService.verifyDevice(authenticatedTenantId, deviceId);
    res.status(200).json({
      success: true,
      data: verification
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /device/:deviceId/status
 * Security admin action to update status of a device (ACTIVE / REVOKED / SUSPENDED)
 */
syncRouter.post("/device/:deviceId/status", async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const authenticatedTenantId = authReq.user?.tenantId;
    if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const deviceId = req.params.deviceId || "";
    const { status, reason } = req.body;

    if (!status || !["ACTIVE", "REVOKED", "SUSPENDED"].includes(status)) {
      res.status(400).json({ success: false, error: "Valid status required ('ACTIVE', 'REVOKED', 'SUSPENDED')." });
      return;
    }

    const device = await prisma.deviceRegistration.findFirst({
      where: { tenantId: authenticatedTenantId, deviceId },
      select: { branchId: true },
    });
    if (!device) {
      res.status(404).json({ success: false, error: "DEVICE_NOT_FOUND" });
      return;
    }
    const canManageDevice = await AuthorizationService.can(
      { userId: authReq.user?.userId || "", tenantId: authenticatedTenantId, role: authReq.user?.role },
      "sync.configure",
      { tenantId: authenticatedTenantId, ...(device.branchId ? { branchId: device.branchId } : {}), allowCrossBranchSync: true, bypassCache: true },
    );
    if (!canManageDevice) {
      res.status(403).json({ success: false, error: "SYNC_DEVICE_BRANCH_FORBIDDEN" });
      return;
    }

    const updated = await DeviceService.updateDeviceStatus(authenticatedTenantId, deviceId, status, reason, device.branchId);
    if (!updated) {
      res.status(404).json({ success: false, error: "DEVICE_NOT_FOUND" });
      return;
    }

    await SyncAuditService.logEvent({
      tenantId: authenticatedTenantId,
      branchId: device.branchId || undefined,
      userId: authReq.user?.userId,
      deviceId,
      operation: status === "REVOKED" ? "DEVICE_REVOKED" : "DEVICE_SUSPENDED",
      result: "SUCCESS",
      error: reason,
      metadata: { newStatus: status }
    });

    res.status(200).json({
      success: true,
      data: updated
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /conflicts
 * Retrieve open conflicts for the tenant and branch
 */
syncRouter.get("/conflicts", requireSyncPermission("sync.view", { tenantWidePermissionKey: "sync.all_branches" }), async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId;
    if (!tenantId || tenantId === "default-tenant" || tenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const branchId = resolveExplicitBranchId(req);

    const conflicts = SyncConflictService.getConflicts(tenantId, branchId);
    res.status(200).json({
      success: true,
      data: conflicts
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /conflicts/:conflictId/resolve
 * Resolve conflict manually via management workflow
 */
syncRouter.post("/conflicts/:conflictId/resolve", async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId;
    if (!tenantId || tenantId === "default-tenant" || tenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const conflictId = req.params.conflictId || "";
    const { strategy } = req.body;

    const conflict = SyncConflictService.getConflicts(tenantId).find((entry) => entry.id === conflictId);
    if (!conflict) {
      res.status(404).json({ success: false, error: "Conflict record not found." });
      return;
    }
    const canResolve = await AuthorizationService.can(
      { userId: authReq.user?.userId || "", tenantId, role: authReq.user?.role },
      "sync.trigger",
      { tenantId, ...(conflict.branchId ? { branchId: conflict.branchId } : {}), allowCrossBranchSync: true, bypassCache: true }
    );
    if (!canResolve) {
      res.status(403).json({ success: false, error: "SYNC_CONFLICT_RESOLUTION_FORBIDDEN" });
      return;
    }

    const resolved = SyncConflictService.resolveConflict(
      conflictId,
      strategy || "MANUAL_MERGE",
      authReq.user?.username || "admin",
      tenantId
    );

    if (!resolved) {
      res.status(404).json({ success: false, error: "Conflict record not found." });
      return;
    }

    res.status(200).json({
      success: true,
      data: resolved
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /audit-logs
 * Query synchronization security audit records
 */
syncRouter.get("/audit-logs", requireSyncPermission("sync.view", { tenantWidePermissionKey: "sync.all_branches" }), async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = authReq.user?.tenantId;
    if (!tenantId || tenantId === "default-tenant" || tenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const branchId = resolveExplicitBranchId(req);
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 100;

    const logs = SyncAuditService.getLogs({ tenantId, branchId, limit });
    res.status(200).json({
      success: true,
      data: logs
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /ack
 * Acknowledge receipt of pull deltas
 */
syncRouter.post("/ack", requireSyncPermission("sync.trigger"), async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const authenticatedTenantId = authReq.user?.tenantId;
    if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const { ackId, deviceId, sequence } = req.body;

    if (deviceId && sequence !== undefined) {
      const device = await prisma.deviceRegistration.findFirst({
        where: { tenantId: authenticatedTenantId, deviceId },
        select: { branchId: true },
      });
      if (!device) {
        res.status(404).json({ success: false, error: "DEVICE_NOT_FOUND" });
        return;
      }
      const canAcknowledgeDevice = await AuthorizationService.can(
        { userId: authReq.user?.userId || "", tenantId: authenticatedTenantId, role: authReq.user?.role },
        "sync.trigger",
        { tenantId: authenticatedTenantId, ...(device.branchId ? { branchId: device.branchId } : {}), allowCrossBranchSync: true, bypassCache: true },
      );
      if (!canAcknowledgeDevice) {
        res.status(403).json({ success: false, error: "SYNC_DEVICE_BRANCH_FORBIDDEN" });
        return;
      }
      DeviceService.updateDeviceSequence(authenticatedTenantId, deviceId, { ackSequence: Number(sequence) });
    }

    res.status(200).json({
      success: true,
      message: `Acknowledge packet ${ackId} registered successfully for device ${deviceId || "unspecified"}`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /devices
 * List all registered devices for the authenticated tenant (Multi-Device Fleet)
 */
syncRouter.get("/devices", requireSyncPermission("sync.view", { tenantWidePermissionKey: "sync.all_branches" }), async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const authenticatedTenantId = authReq.user?.tenantId;
    if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const branchId = resolveExplicitBranchId(req);
    const canViewAllBranches = await AuthorizationService.can(
      { userId: authReq.user?.userId || "", tenantId: authenticatedTenantId, role: authReq.user?.role },
      "sync.all_branches",
      { tenantId: authenticatedTenantId },
    );
    if (!branchId && !canViewAllBranches) {
      res.status(403).json({ success: false, error: "TRUSTED_BRANCH_CONTEXT_REQUIRED" });
      return;
    }
    const devices = await DeviceService.getTenantDevices(authenticatedTenantId, canViewAllBranches ? undefined : branchId);

    res.status(200).json({
      success: true,
      data: devices
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /device/:deviceId/sequence
 * Update cursor sequence and version vector for a device
 */
syncRouter.post("/device/:deviceId/sequence", requireSyncPermission("sync.configure"), async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const authenticatedTenantId = authReq.user?.tenantId;
    if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const deviceId = String(req.params.deviceId || "");
    const { syncedSequence, ackSequence, versionVector } = req.body;

    if (!deviceId) {
      res.status(400).json({ success: false, error: "deviceId parameter is required" });
      return;
    }

    const device = await prisma.deviceRegistration.findFirst({
      where: { tenantId: authenticatedTenantId, deviceId },
      select: { branchId: true },
    });
    if (!device) {
      res.status(404).json({ success: false, error: "DEVICE_NOT_FOUND" });
      return;
    }
    const canManageDevice = await AuthorizationService.can(
      { userId: authReq.user?.userId || "", tenantId: authenticatedTenantId, role: authReq.user?.role },
      "sync.configure",
      { tenantId: authenticatedTenantId, ...(device.branchId ? { branchId: device.branchId } : {}), allowCrossBranchSync: true, bypassCache: true },
    );
    if (!canManageDevice) {
      res.status(403).json({ success: false, error: "SYNC_DEVICE_BRANCH_FORBIDDEN" });
      return;
    }

    if (syncedSequence !== undefined || ackSequence !== undefined) {
      DeviceService.updateDeviceSequence(authenticatedTenantId, deviceId, {
        syncedSequence: syncedSequence !== undefined ? Number(syncedSequence) : undefined,
        ackSequence: ackSequence !== undefined ? Number(ackSequence) : undefined
      });
    }

    if (versionVector && typeof versionVector === "object") {
      DeviceService.updateVersionVector(authenticatedTenantId, deviceId, versionVector);
    }

    const updated = await DeviceService.getDevice(authenticatedTenantId, deviceId);
    res.status(200).json({
      success: true,
      data: updated
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /integrity-check
 * Verifies financial ledger integrity and accounting invariants
 */
syncRouter.post("/integrity-check", requireSyncPermission("accounting.journal.view"), async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const authenticatedTenantId = authReq.user?.tenantId;
    if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const branchId = req.body.branchId || resolveExplicitBranchId(req);

    const report = await SyncFinancialIntegrityService.verifyTenantIntegrity(
      authenticatedTenantId,
      branchId
    );

    res.status(200).json({
      success: true,
      data: report
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /compensating-transaction
 * Creates a formal compensating event (Reversing Journal Entry, Credit Note, Inventory Reconciliation)
 */
syncRouter.post("/compensating-transaction", async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const authenticatedTenantId = authReq.user?.tenantId;
    if (!authenticatedTenantId || authenticatedTenantId === "default-tenant" || authenticatedTenantId === "TEN-DEV-001") {
       res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
       return;
    }
    const authenticatedUserId = authReq.user?.userId || "system";
    const { type, payload } = req.body;

    if (!type || !payload) {
      res.status(400).json({ success: false, error: "type and payload are required." });
      return;
    }

    const requiredPermission =
      type === "REVERSING_JOURNAL_ENTRY" ? "accounting.journal.post" :
      type === "INVENTORY_RECONCILIATION" ? "inventory.adjust" :
      type === "CREDIT_NOTE" && payload.invoiceType === "SALE" ? "sales.refund" :
      type === "CREDIT_NOTE" && payload.invoiceType === "PURCHASE" ? "purchases.invoice.approve" :
      null;
    if (!requiredPermission) {
      res.status(400).json({ success: false, error: "COMPENSATING_TRANSACTION_TYPE_OR_SCOPE_INVALID" });
      return;
    }
    const branchId = typeof payload.branchId === "string" ? payload.branchId : resolveExplicitBranchId(req);
    if (!branchId) {
      res.status(403).json({ success: false, error: "TRUSTED_BRANCH_CONTEXT_REQUIRED" });
      return;
    }
    const authorized = await AuthorizationService.can(
      { userId: authenticatedUserId, tenantId: authenticatedTenantId, role: authReq.user?.role },
      requiredPermission,
      { tenantId: authenticatedTenantId, ...(branchId ? { branchId } : {}), allowCrossBranchSync: true, bypassCache: true }
    );
    if (!authorized) {
      res.status(403).json({ success: false, error: "COMPENSATING_TRANSACTION_FORBIDDEN" });
      return;
    }

    let result: any = null;

    if (type === "REVERSING_JOURNAL_ENTRY") {
      result = CompensatingTransactionService.generateReversingJournalEntry({
        ...payload,
        tenantId: authenticatedTenantId,
        branchId,
        actorId: authenticatedUserId
      });
    } else if (type === "CREDIT_NOTE") {
      result = CompensatingTransactionService.generateCreditNote({
        ...payload,
        tenantId: authenticatedTenantId,
        branchId,
        actorId: authenticatedUserId
      });
    } else if (type === "INVENTORY_RECONCILIATION") {
      result = CompensatingTransactionService.generateInventoryReconciliation({
        ...payload,
        tenantId: authenticatedTenantId,
        branchId,
        actorId: authenticatedUserId
      });
    } else {
      res.status(400).json({ success: false, error: `Unsupported compensating transaction type: ${type}` });
      return;
    }

    await SyncAuditService.logEvent({
      tenantId: authenticatedTenantId,
      userId: authenticatedUserId,
      operation: "COMPENSATING_TRANSACTION_CREATED",
      result: "SUCCESS",
      metadata: { type, id: result.id }
    });

    res.status(200).json({
      success: true,
      data: result
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});
