// server/modules/replication/replication.router.ts

import { Router, Response } from "express";
import { authenticateToken, requireRoles, AuthenticatedRequest } from "../../middleware/auth.middleware.js";
import { Role } from "@prisma/client";
import { requirePermission } from "../../middleware/permission.middleware.js";
import { ReplicationService } from "./replication.service.js";
import { ReplicationPublisher } from "./replication.publisher.js";
import { ReplicationGateway } from "./replication.gateway.js";
import { BusinessEventType } from "./replication.types.js";

const replicationRouter = Router();

/**
 * GET /api/replication/status
 * Fetches real-time status and telemetry variables
 */
replicationRouter.get(
  "/status",
  authenticateToken,
  requirePermission("sync.view"),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const stats = await ReplicationService.getReplicationMetrics();
      const activeSessions = ReplicationGateway.getActiveSessions(req.user?.tenantId || "");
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
  requirePermission("sync.trigger"),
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

      const response = await ReplicationService.recoverMissedEvents(
        {
          branchId,
          lastKnownSequence: Number(lastKnownSequence),
          vectorClock: vectorClock || {},
        },
        req.user?.userId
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
  requirePermission("sync.view"),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const originBranchId = (req.query.originBranchId as string | undefined) || req.user?.branchId;
      if (!originBranchId) {
        return res.status(400).json({ success: false, error: "BRANCH_REQUIRED", message: "originBranchId is required for branch-scoped replay." });
      }
      const type = req.query.type as BusinessEventType | undefined;
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;

      const events = await ReplicationService.replayEventStream({
        originBranchId,
        type,
        limit,
        userId: req.user?.userId,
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
  requireRoles([Role.ADMIN, Role.ACCOUNTANT, Role.PHARMACIST, Role.INVENTORY_MANAGER]),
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

      const event = await ReplicationPublisher.publish({
        type,
        branchId,
        payload,
        userId: req.user?.userId,
        tenantId: req.user?.tenantId ?? undefined,
        targetBranchId,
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
