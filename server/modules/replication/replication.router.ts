// server/modules/replication/replication.router.ts

import { Router, Response } from "express";
import { authenticateToken, AuthenticatedRequest } from "../../middleware/auth.middleware.js";
import { ReplicationService } from "./replication.service.js";
import { ReplicationPublisher } from "./replication.publisher.js";
import { ReplicationGateway } from "./replication.gateway.js";
import { BusinessEventType } from "./replication.types.js";
import { AuthorizationService } from "../../services/rbac/authorization.service.js";

const replicationRouter = Router();

/**
 * GET /api/replication/status
 * Fetches real-time status and telemetry variables
 */
replicationRouter.get(
  "/status",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const tenantId = req.user?.tenantId?.trim();
      const branchId = req.user?.branchId?.trim() || null;
      const userId = req.user?.userId || "";
      if (!tenantId || !userId) {
        return res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      }

      const userContext = { userId, tenantId, role: req.user?.role };
      const hasAllBranchScope = await AuthorizationService.can(
        userContext,
        "sync.all_branches",
        { tenantId, bypassCache: true },
      );
      const canViewTenantSync = await AuthorizationService.can(userContext, "sync.view", { tenantId, bypassCache: true });
      const canViewBranch = branchId
        ? await AuthorizationService.can(userContext, "sync.view", { tenantId, branchId, allowCrossBranchSync: true, bypassCache: true })
        : canViewTenantSync;
      const canViewAllBranches = hasAllBranchScope && canViewTenantSync;
      if (branchId ? !canViewBranch : !canViewAllBranches) {
        return res.status(403).json({ success: false, error: "SYNC_VIEW_FORBIDDEN" });
      }

      const stats = await ReplicationService.getReplicationMetrics({
        branchId,
        includeAllBranches: canViewAllBranches,
      });
      const activeSessions = ReplicationGateway.getActiveSessions(tenantId, branchId, canViewAllBranches);
      return res.json({
        success: true,
        ...stats,
        activeSessions,
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: "INTERNAL_ERROR",
        message: err.message,
      });
    }
  }
);

/**
 * POST /api/replication/recover
 * Replays missed events for a branch that was disconnected
 */
replicationRouter.post(
  "/recover",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { branchId, lastKnownSequence, vectorClock } = req.body;

      if (!branchId || lastKnownSequence === undefined) {
        return res.status(400).json({
          success: false,
          error: "MALFORMED_REQUEST",
          message: "branchId and lastKnownSequence are required.",
        });
      }

      const tenantId = req.user?.tenantId?.trim();
      const userId = req.user?.userId || "";
      if (!tenantId || !userId) {
        return res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      }
      const canTrigger = await AuthorizationService.can(
        { userId, tenantId, role: req.user?.role },
        "sync.trigger",
        { tenantId, branchId: String(branchId), allowCrossBranchSync: true, bypassCache: true },
      );
      if (!canTrigger) {
        return res.status(403).json({ success: false, error: "SYNC_TRIGGER_FORBIDDEN" });
      }

      const response = await ReplicationService.recoverMissedEvents(
        {
          tenantId,
          branchId: String(branchId),
          lastKnownSequence: Number(lastKnownSequence),
          vectorClock: vectorClock || {},
        },
        userId
      );

      return res.json({
        success: true,
        ...response,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: "INTERNAL_ERROR",
        message: err.message,
      });
    }
  }
);

/**
 * GET /api/replication/replay
 * Fetches the historical log of sync events for replay operations
 */
replicationRouter.get(
  "/replay",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const tenantId = req.user?.tenantId?.trim();
      const userId = req.user?.userId || "";
      const sessionBranchId = req.user?.branchId?.trim() || null;
      const requestedOriginBranchId = typeof req.query.originBranchId === "string"
        ? req.query.originBranchId.trim()
        : "";
      if (!tenantId || !userId) {
        return res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      }

      const userContext = { userId, tenantId, role: req.user?.role };
      const hasAllBranchScope = await AuthorizationService.can(
        userContext,
        "sync.all_branches",
        { tenantId, bypassCache: true },
      );
      const canViewTenantSync = await AuthorizationService.can(userContext, "sync.view", { tenantId, bypassCache: true });
      const canViewAllBranches = hasAllBranchScope && canViewTenantSync;
      const selectedBranchId = requestedOriginBranchId || sessionBranchId;
      if (selectedBranchId) {
        const canViewSelectedBranch = await AuthorizationService.can(
          userContext,
          "sync.view",
          { tenantId, branchId: selectedBranchId, allowCrossBranchSync: true, bypassCache: true },
        );
        if (!canViewSelectedBranch) {
          return res.status(403).json({ success: false, error: "SYNC_VIEW_FORBIDDEN" });
        }
      } else if (!canViewAllBranches) {
        return res.status(403).json({ success: false, error: "TRUSTED_BRANCH_CONTEXT_REQUIRED" });
      }

      const type = req.query.type as BusinessEventType | undefined;
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
      const originBranchId = canViewAllBranches ? (requestedOriginBranchId || undefined) : selectedBranchId!;

      const events = await ReplicationService.replayEventStream({
        originBranchId,
        type,
        limit,
        userId,
      });

      return res.json({
        success: true,
        events,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: "INTERNAL_ERROR",
        message: err.message,
      });
    }
  }
);

/**
 * POST /api/replication/test-publish
 * Triggers a manual replication event for demonstration/testing/diagnostic purposes
 */
replicationRouter.post(
  "/test-publish",
  authenticateToken,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { type, branchId, payload, targetBranchId } = req.body;

      if (!type || !branchId || !payload) {
        return res.status(400).json({
          success: false,
          error: "MALFORMED_REQUEST",
          message: "type, branchId, and payload are required fields.",
        });
      }

      const tenantId = req.user?.tenantId?.trim();
      const userId = req.user?.userId || "";
      if (!tenantId || !userId) {
        return res.status(403).json({ success: false, error: "TRUSTED_TENANT_CONTEXT_REQUIRED" });
      }
      const userContext = { userId, tenantId, role: req.user?.role };
      const canTriggerOrigin = await AuthorizationService.can(
        userContext,
        "sync.trigger",
        { tenantId, branchId: String(branchId), allowCrossBranchSync: true, bypassCache: true },
      );
      if (!canTriggerOrigin) {
        return res.status(403).json({ success: false, error: "SYNC_TRIGGER_FORBIDDEN" });
      }

      let effectiveTargetBranchId = typeof targetBranchId === "string" ? targetBranchId.trim() : "";
      if (effectiveTargetBranchId) {
        const canTriggerTarget = await AuthorizationService.can(
          userContext,
          "sync.trigger",
          { tenantId, branchId: effectiveTargetBranchId, allowCrossBranchSync: true, bypassCache: true },
        );
        if (!canTriggerTarget) {
          return res.status(403).json({ success: false, error: "SYNC_TARGET_BRANCH_FORBIDDEN" });
        }
      } else {
        const canBroadcastAllBranches = await AuthorizationService.can(
          userContext,
          "sync.all_branches",
          { tenantId, bypassCache: true },
        );
        const canTriggerTenantSync = await AuthorizationService.can(
          userContext,
          "sync.trigger",
          { tenantId, bypassCache: true },
        );
        if (!canBroadcastAllBranches || !canTriggerTenantSync) {
          // Branch-scoped trigger grants must never become tenant-wide broadcasts.
          effectiveTargetBranchId = String(branchId);
        }
      }

      const event = await ReplicationPublisher.publish({
        type,
        branchId: String(branchId),
        payload,
        userId,
        tenantId,
        ...(effectiveTargetBranchId ? { targetBranchId: effectiveTargetBranchId } : {}),
      });

      return res.json({
        success: true,
        event,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: "INTERNAL_ERROR",
        message: err.message,
      });
    }
  }
);

export { replicationRouter };
export default replicationRouter;
