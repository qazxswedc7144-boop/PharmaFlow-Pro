// server/modules/sync/sync-metrics.service.ts
// Observability & Structured Synchronization Metrics for Phase 8.3

export interface SyncMetricsSnapshot {
  tenantId: string;
  branchId?: string;
  syncDurationMs: number;
  pushDurationMs: number;
  pullDurationMs: number;
  mutationsProcessed: number;
  mutationsFailed: number;
  mutationsRetried: number;
  conflictsCount: number;
  duplicatesCount: number;
  bytesUploaded: number;
  bytesDownloaded: number;
  lastSuccessfulSync: string | null;
  lastFailedSync: string | null;
  lastError: string | null;
  activeDevicesCount: number;
  revokedDevicesCount: number;
  systemHealth: "HEALTHY" | "DEGRADED" | "CRITICAL";
  timestamp: string;
}

export class SyncMetricsService {
  private static metricsByTenant = new Map<string, SyncMetricsSnapshot>();

  private static getMetricsKey(tenantId: string, branchId?: string): string {
    return branchId ? `${tenantId}:${branchId}` : tenantId;
  }

  /**
   * Initializes or gets current metrics record for a tenant
   */
  private static getOrCreateMetrics(tenantId: string, branchId?: string): SyncMetricsSnapshot {
    const key = this.getMetricsKey(tenantId, branchId);
    let snapshot = this.metricsByTenant.get(key);
    if (!snapshot) {
      snapshot = {
        tenantId,
        ...(branchId ? { branchId } : {}),
        syncDurationMs: 0,
        pushDurationMs: 0,
        pullDurationMs: 0,
        mutationsProcessed: 0,
        mutationsFailed: 0,
        mutationsRetried: 0,
        conflictsCount: 0,
        duplicatesCount: 0,
        bytesUploaded: 0,
        bytesDownloaded: 0,
        lastSuccessfulSync: null,
        lastFailedSync: null,
        lastError: null,
        activeDevicesCount: 1,
        revokedDevicesCount: 0,
        systemHealth: "HEALTHY",
        timestamp: new Date().toISOString()
      };
      this.metricsByTenant.set(key, snapshot);
    }
    return snapshot;
  }

  /**
   * Records a push batch operation metrics
   */
  static recordPushMetrics(params: {
    tenantId: string;
    durationMs: number;
    processedCount: number;
    failedCount: number;
    duplicateCount: number;
    conflictCount: number;
    payloadBytes: number;
    success: boolean;
    error?: string | null;
    branchId?: string;
  }): void {
    const m = this.getOrCreateMetrics(params.tenantId, params.branchId);
    const now = new Date().toISOString();

    m.pushDurationMs = params.durationMs;
    m.syncDurationMs = params.durationMs;
    m.mutationsProcessed += params.processedCount;
    m.mutationsFailed += params.failedCount;
    m.duplicatesCount += params.duplicateCount;
    m.conflictsCount += params.conflictCount;
    m.bytesUploaded += params.payloadBytes;
    m.timestamp = now;

    if (params.success) {
      m.lastSuccessfulSync = now;
      m.systemHealth = "HEALTHY";
    } else {
      m.lastFailedSync = now;
      m.lastError = params.error || "Push operation failed";
      m.systemHealth = m.mutationsFailed > 10 ? "DEGRADED" : "HEALTHY";
    }
  }

  /**
   * Records a pull delta operation metrics
   */
  static recordPullMetrics(params: {
    tenantId: string;
    durationMs: number;
    changesReturned: number;
    responseBytes: number;
    success: boolean;
    error?: string | null;
    branchId?: string;
  }): void {
    const m = this.getOrCreateMetrics(params.tenantId, params.branchId);
    const now = new Date().toISOString();

    m.pullDurationMs = params.durationMs;
    m.bytesDownloaded += params.responseBytes;
    m.timestamp = now;

    if (params.success) {
      m.lastSuccessfulSync = now;
    } else {
      m.lastFailedSync = now;
      m.lastError = params.error || "Pull operation failed";
    }
  }

  /**
   * Returns current snapshot for a tenant
   */
  static getMetrics(tenantId: string, branchId?: string): SyncMetricsSnapshot {
    if (branchId) return { ...this.getOrCreateMetrics(tenantId, branchId) };

    const snapshots = Array.from(this.metricsByTenant.values()).filter((snapshot) => snapshot.tenantId === tenantId);
    if (snapshots.length === 0) return { ...this.getOrCreateMetrics(tenantId) };
    if (snapshots.length === 1) return { ...snapshots[0]! };

    const latest = (values: Array<string | null>): string | null =>
      values.filter((value): value is string => Boolean(value)).sort().at(-1) || null;
    const healthRank = { HEALTHY: 0, DEGRADED: 1, CRITICAL: 2 } as const;
    const worstHealth = snapshots.reduce((worst, snapshot) =>
      healthRank[snapshot.systemHealth] > healthRank[worst] ? snapshot.systemHealth : worst,
      "HEALTHY" as SyncMetricsSnapshot["systemHealth"],
    );

    return {
      tenantId,
      syncDurationMs: Math.max(...snapshots.map((snapshot) => snapshot.syncDurationMs)),
      pushDurationMs: Math.max(...snapshots.map((snapshot) => snapshot.pushDurationMs)),
      pullDurationMs: Math.max(...snapshots.map((snapshot) => snapshot.pullDurationMs)),
      mutationsProcessed: snapshots.reduce((sum, snapshot) => sum + snapshot.mutationsProcessed, 0),
      mutationsFailed: snapshots.reduce((sum, snapshot) => sum + snapshot.mutationsFailed, 0),
      mutationsRetried: snapshots.reduce((sum, snapshot) => sum + snapshot.mutationsRetried, 0),
      conflictsCount: snapshots.reduce((sum, snapshot) => sum + snapshot.conflictsCount, 0),
      duplicatesCount: snapshots.reduce((sum, snapshot) => sum + snapshot.duplicatesCount, 0),
      bytesUploaded: snapshots.reduce((sum, snapshot) => sum + snapshot.bytesUploaded, 0),
      bytesDownloaded: snapshots.reduce((sum, snapshot) => sum + snapshot.bytesDownloaded, 0),
      lastSuccessfulSync: latest(snapshots.map((snapshot) => snapshot.lastSuccessfulSync)),
      lastFailedSync: latest(snapshots.map((snapshot) => snapshot.lastFailedSync)),
      lastError: snapshots.sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0]?.lastError || null,
      activeDevicesCount: snapshots.reduce((sum, snapshot) => sum + snapshot.activeDevicesCount, 0),
      revokedDevicesCount: snapshots.reduce((sum, snapshot) => sum + snapshot.revokedDevicesCount, 0),
      systemHealth: worstHealth,
      timestamp: latest(snapshots.map((snapshot) => snapshot.timestamp)) || new Date().toISOString(),
    };
  }

  /**
   * Returns all tenant metrics snapshots for system administration
   */
  static getAllMetrics(): SyncMetricsSnapshot[] {
    return Array.from(this.metricsByTenant.values());
  }

  /**
   * Resets tenant metrics (e.g. for test isolation)
   */
  static reset(tenantId?: string): void {
    if (tenantId) {
      for (const key of this.metricsByTenant.keys()) {
        if (key === tenantId || key.startsWith(`${tenantId}:`)) this.metricsByTenant.delete(key);
      }
    } else {
      this.metricsByTenant.clear();
    }
  }
}
