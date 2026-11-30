// server/modules/replication/replication.service.ts

import { tenantPrisma } from "../../database/tenantPrisma.js";
import { ReplicationEvent, BusinessEventType, SyncRecoveryRequest, SyncRecoveryResponse } from "./replication.types.js";
import { RedisConnectionManager } from "../../database/redis.js";

export class ReplicationService {
  /**
   * Recovers missed replication events for a branch that was offline or disconnected.
   * Matches sequence number and target branch isolation logic.
   */
  static async recoverMissedEvents(request: SyncRecoveryRequest, userId?: string): Promise<SyncRecoveryResponse> {
    const { tenantId, branchId, lastKnownSequence } = request;

    console.log(`[REPLICATION_SERVICE] Initiate recovery for tenant ${tenantId}, branch ${branchId}. Last known local sequence: ${lastKnownSequence}`);

    try {
      if (!tenantId || !branchId) {
        throw new Error("TRUSTED_TENANT_AND_BRANCH_REQUIRED");
      }

      // Read only events belonging to the explicitly trusted tenant.
      const rawEvents = await tenantPrisma.syncEvent.findMany({
        where: {
          tenantId,
          sequence: { gt: BigInt(lastKnownSequence) },
        },
        orderBy: { sequence: "asc" },
        take: 500,
      });

      // SyncEvent stores the origin branch, while the publication audit stores
      // targetBranchId/targetBranchIds. Without that metadata a targeted event
      // cannot safely be distinguished from a global broadcast, so omit it.
      const eventIds = rawEvents.map((event) => event.eventId);
      const publicationAudits = eventIds.length
        ? await tenantPrisma.auditLog.findMany({
            where: {
              tenantId,
              action: "REPLICATION_PUBLISHED",
              entity: "ReplicationEvent",
              entityId: { in: eventIds },
            },
            select: { entityId: true, after: true },
          })
        : [];
      const publicationMetadata = new Map<string, any>(publicationAudits.map((audit) => {
        let parsed: any = {};
        try {
          parsed = typeof audit.after === "string" ? JSON.parse(audit.after) : {};
        } catch {
          parsed = {};
        }
        return [audit.entityId, parsed] as const;
      }));

      const recoveredEvents: ReplicationEvent[] = rawEvents
        .filter((event) => {
          if (!event.branchId || event.branchId === branchId) return false;
          const metadata = publicationMetadata.get(event.eventId);
          if (!metadata) return false;
          const targetBranchId = typeof metadata.targetBranchId === "string" ? metadata.targetBranchId : null;
          const targetBranchIds = Array.isArray(metadata.targetBranchIds)
            ? metadata.targetBranchIds.filter((id: unknown): id is string => typeof id === "string")
            : [];
          const isGlobalBroadcast = !targetBranchId && targetBranchIds.length === 0;
          return isGlobalBroadcast || targetBranchId === branchId || targetBranchIds.includes(branchId);
        })
        .map((evt) => ({
          id: evt.eventId,
          type: evt.eventType as BusinessEventType,
          branchId: evt.branchId!,
          timestamp: evt.clientTime.toISOString(),
          payload: evt.payload,
          sequence: Number(evt.sequence),
          vectorClock: (evt.vectorClock as Record<string, number>) || {},
          checksum: evt.checksum || undefined,
        }));

      // Log immutable audit event for recovery
      if (recoveredEvents.length > 0) {
        await tenantPrisma.auditLog.create({
          data: {
            action: "REPLICATION_RECOVERED",
            entity: "Branch",
            entityId: branchId,
            before: JSON.stringify({ lastKnownSequence }),
            after: JSON.stringify({
              recoveredCount: recoveredEvents.length,
              recoveredSequences: recoveredEvents.map(e => e.sequence)
            }),
            userId: userId || "system",
            branchId,
          }
        });

        console.log(`[REPLICATION_SERVICE] Replayed ${recoveredEvents.length} missed events to branch ${branchId}`);
      }

      return {
        recoveredEvents,
        isFullySynced: rawEvents.length < 500 // if we got less than the max capacity chunk, we assume fully synced
      };
    } catch (err: any) {
      console.error(`[REPLICATION_SERVICE] Missed event recovery failed for branch ${branchId}:`, err.message);
      return {
        recoveredEvents: [],
        isFullySynced: false
      };
    }
  }

  /**
   * Manual replay of a historical queue by admin/accountants.
   */
  static async replayEventStream(params: {
    originBranchId?: string;
    type?: BusinessEventType;
    limit?: number;
    userId?: string;
  }): Promise<ReplicationEvent[]> {
    const { limit = 100, originBranchId, type } = params;

    try {
      const parentWhere: any = {};
      if (originBranchId) {
        parentWhere.branchId = originBranchId;
      }
      if (type) {
        parentWhere.eventType = type;
      }

      const rawEvents = await tenantPrisma.syncEvent.findMany({
        where: parentWhere,
        orderBy: {
          sequence: "desc"
        },
        take: limit
      });

      const processedEvents = rawEvents.map((evt) => ({
        id: evt.eventId,
        type: evt.eventType as BusinessEventType,
        branchId: evt.branchId || "unknown",
        timestamp: evt.clientTime.toISOString(),
        payload: evt.payload,
        sequence: Number(evt.sequence),
        vectorClock: (evt.vectorClock as Record<string, number>) || {},
        checksum: evt.checksum || undefined,
      })).reverse();

      // Log auditing record for system replay
      await tenantPrisma.auditLog.create({
        data: {
          action: "REPLICATION_REPLAYED",
          entity: "System",
          entityId: "ReplayStream",
          before: JSON.stringify(params),
          after: JSON.stringify({ replayedCount: processedEvents.length }),
          userId: params.userId || "system",
        }
      });

      return processedEvents;
    } catch (err: any) {
      console.error("[REPLICATION_SERVICE] Failed to replay event stream queue:", err.message);
      return [];
    }
  }

  /**
   * Check total event logs and sync status metrics.
   */
  static async getReplicationMetrics(scope: {
    branchId?: string | null;
    includeAllBranches?: boolean;
  } = {}): Promise<{
    redisConnected: boolean;
    syncEventsCount: number;
    auditLogsEventsCount: number;
  }> {
    const branchFilter = scope.includeAllBranches ? {} : (scope.branchId ? { branchId: scope.branchId } : { branchId: "__NO_TRUSTED_BRANCH__" });
    const redis = RedisConnectionManager.getClient();
    const redisConnected = redis !== null && !(RedisConnectionManager as any).isMemoryFallback;
    
    let syncEventsCount = 0;
    let auditLogsEventsCount = 0;
    
    try {
      syncEventsCount = await tenantPrisma.syncEvent.count({ where: branchFilter });
      auditLogsEventsCount = await tenantPrisma.auditLog.count({
        where: {
          ...branchFilter,
          action: {
            in: ["REPLICATION_PUBLISHED", "REPLICATION_RECEIVED", "REPLICATION_REPLAYED", "REPLICATION_RECOVERED"]
          }
        }
      });
    } catch (err) {
      // Ignored / count fallback
    }

    return {
      redisConnected,
      syncEventsCount,
      auditLogsEventsCount
    };
  }
}
