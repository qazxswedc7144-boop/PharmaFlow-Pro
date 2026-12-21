// server/modules/replication/replication.router.ts

import { Router, Response } from "express";
import { authenticateToken, AuthenticatedRequest } from "../../middleware/auth.middleware.js";
import { prisma } from "../../database/prisma.js";
import { AuthorizationService } from "../../services/rbac/authorization.service.js";
import { requiresAllBranchesPermission } from "../../services/rbac/route-permission.policy.js";
import { requireTenantPermission, requireBodyBranchPermission } from "../../middleware/permission.middleware.js";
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
  requireTenantPermission("sync.view"),
  requireTenantPermission("sync.all_branches"),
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
  requireTenantPermission("sync.trigger"),
  requireTenantPermission("sync.all_branches"),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const tenantId = req.user?.tenantId?.trim();
      const userId = req.user?.userId?.trim();
      const branchId = typeof req.body?.branchId === "string" ? req.body.branchId.trim() : "";
      const sequence = Number(req.body?.lastKnownSequence);

      if (!tenantId || !userId || !branchId || req.body?.lastKnownSequence === undefined ||
          !Number.isSafeInteger(sequence) || sequence < 0) {
        return res.status(400).json({
          success: false,
          error: "MALFORMED_REQUEST",
          message: "Trusted tenant, branchId, and a non-negative lastKnownSequence are required.",
        });
      }

      // Recovery reads tenant-wide event history, so the route requires
      // tenant-level sync.trigger and sync.all_branches before branch lookup.
      const targetBranch = await prisma.branch.findFirst({
        where: { id: branchId, tenantId, isActive: true },
        select: { id: true }
      });
      if (!targetBranch) {
        return res.status(403).json({ success: false, error: "BRANCH_SCOPE_FORBIDDEN" });
      }

      const response = await ReplicationService.recoverMissedEvents(
        {
          branchId: targetBranch.id,
          lastKnownSequence: sequence,
          vectorClock: req.body?.vectorClock || {},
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
      const userId = req.user?.userId?.trim();
      if (!tenantId || !userId) {
        return res.status(403).json({ success: false, error: "TRUSTED_TENANT_REQUIRED" });
      }

      const assignedBranchId = req.user?.branchId?.trim() ||
        await AuthorizationService.resolveDefaultBranchId(tenantId, userId);
      const requestedOrigin = typeof req.query.originBranchId === "string"
        ? req.query.originBranchId.trim()
        : "";
      const originBranchId = requestedOrigin || assignedBranchId || "";
      if (!originBranchId) {
        return res.status(403).json({ success: false, error: "BRANCH_SCOPE_FORBIDDEN" });
      }

      const originBranch = await prisma.branch.findFirst({
        where: { id: originBranchId, tenantId, isActive: true },
        select: { id: true }
      });
      if (!originBranch) {
        return res.status(403).json({ success: false, error: "BRANCH_SCOPE_FORBIDDEN" });
      }

      const userContext = {
        userId,
        username: req.user?.username,
        role: req.user?.role,
        tenantId,
        branchId: assignedBranchId || null
      };
      let allowed = false;
      if (assignedBranchId && originBranchId === assignedBranchId) {
        allowed = await AuthorizationService.can(userContext, "sync.view", {
          tenantId,
          branchId: originBranchId
        });
      } else {
        // Cross-branch replay must pass tenant-level view and all-branches
        // checks; branch-local grants cannot authorize another branch.
        const tenantContext = { ...userContext, branchId: null };
        const [canViewTenant, canViewAllBranches] = await Promise.all([
          AuthorizationService.can(tenantContext, "sync.view", { tenantId, branchId: null }),
          AuthorizationService.can(tenantContext, "sync.all_branches", { tenantId, branchId: null })
        ]);
        allowed = canViewTenant && canViewAllBranches;
      }
      if (!allowed) {
        return res.status(403).json({
          success: false,
          error: "PERMISSION_DENIED",
          requiredPermission: "sync.all_branches"
        });
      }

      const type = req.query.type as BusinessEventType | undefined;
      const rawLimit = req.query.limit ? Number.parseInt(req.query.limit as string, 10) : 50;
      const limit = Number.isSafeInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 50;
      const events = await ReplicationService.replayEventStream({
        originBranchId: originBranch.id,
        type,
        limit,
        userId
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
  requireBodyBranchPermission("sync.trigger"),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { type, branchId, payload } = req.body;
      let targetBranchId = typeof req.body?.targetBranchId === "string"
        ? req.body.targetBranchId.trim()
        : undefined;
      const tenantId = req.user?.tenantId?.trim();

      if (!type || !branchId || !payload || !tenantId || !req.user?.userId) {
        return res.status(400).json({
          success: false,
          error: "MALFORMED_REQUEST",
          message: "type, branchId, payload, and authenticated tenant context are required.",
        });
      }

      const authenticatedBranchId: string | undefined = req.user.branchId ||
        (await AuthorizationService.resolveDefaultBranchId(tenantId, req.user.userId)) ||
        undefined;

      const allBranchesAllowed = await AuthorizationService.can(
        {
          userId: req.user.userId,
          username: req.user.username,
          role: req.user.role,
          tenantId,
          branchId: null
        },
        "sync.all_branches",
        { tenantId, branchId: null }
      );

      const needsAllBranches = requiresAllBranchesPermission(
        String(branchId),
        targetBranchId,
        authenticatedBranchId
      );

      if (needsAllBranches && !allBranchesAllowed) {
        return res.status(403).json({
          success: false,
          error: "ALL_BRANCHES_PERMISSION_REQUIRED",
          requiredPermission: "sync.all_branches"
        });
      }

      let targetBranchIds: string[] | undefined;
      if (!allBranchesAllowed) {
        if (!authenticatedBranchId || String(branchId) !== authenticatedBranchId) {
          return res.status(403).json({ success: false, error: "CURRENT_BRANCH_ONLY" });
        }
        if (targetBranchId && targetBranchId !== authenticatedBranchId) {
          return res.status(403).json({ success: false, error: "CURRENT_BRANCH_ONLY" });
        }
        // An omitted target would mean group:all in the publisher. Pin it to the
        // authenticated branch instead of broadcasting outside the user's scope.
        targetBranchId = authenticatedBranchId;
      } else if (targetBranchId) {
        const targetBranch = await prisma.branch.findFirst({
          where: { id: targetBranchId, tenantId, isActive: true },
          select: { id: true }
        });
        if (!targetBranch) {
          return res.status(404).json({ success: false, error: "TARGET_BRANCH_NOT_FOUND" });
        }
      } else {
        // Expand tenant-wide publishing into explicit tenant branch channels;
        // never use the publisher's global group:all channel.
        const tenantBranches = await prisma.branch.findMany({
          where: { tenantId, isActive: true },
          select: { id: true }
        });
        const expandedBranchIds = tenantBranches.map((branch: { id: string }) => branch.id);
        if (expandedBranchIds.length === 0) {
          return res.status(409).json({ success: false, error: "NO_ACTIVE_TENANT_BRANCHES" });
        }
        targetBranchIds = expandedBranchIds;
      }

      const event = await ReplicationPublisher.publish({
        type,
        branchId,
        payload,
        userId: req.user?.userId,
        tenantId,
        targetBranchId,
        targetBranchIds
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
