// server/modules/sync/device.service.ts
// Device Identity and Access Control Engine for Phase 8.3 Enterprise Synchronization

import { DeviceIdentity, DeviceStatus, SYNC_PROTOCOL_VERSION } from "./sync.types.js";
import { prisma } from "../../database/prisma.js";

export class DeviceService {
  // In-memory caching layer with durable Prisma fallback
  private static deviceCache = new Map<string, DeviceIdentity>();

  /**
   * Generates composite device cache key scoped by tenant
   */
  private static getCacheKey(tenantId: string, deviceId: string): string {
    return `${tenantId}:${deviceId}`;
  }

  private static fromDatabaseRecord(dbDevice: any, existing?: DeviceIdentity): DeviceIdentity {
    const rawStatus = String(dbDevice.status || "ACTIVE").toUpperCase();
    const status: DeviceStatus = ["ACTIVE", "REVOKED", "SUSPENDED"].includes(rawStatus)
      ? rawStatus as DeviceStatus
      : "SUSPENDED";
    return {
      deviceId: dbDevice.deviceId,
      installationId: existing?.installationId || "INST-" + dbDevice.deviceId,
      deviceName: dbDevice.deviceName,
      tenantId: dbDevice.tenantId,
      branchId: dbDevice.branchId,
      userId: existing?.userId || "system",
      lastSeenAt: dbDevice.lastSync.toISOString(),
      appVersion: dbDevice.appVersion || "1.0.0",
      schemaVersion: existing?.schemaVersion || SYNC_PROTOCOL_VERSION,
      status,
      syncHealth: status === "ACTIVE" ? "HEALTHY" : "UNHEALTHY",
      lastSyncedSequence: existing?.lastSyncedSequence || 0,
      lastAcknowledgedSequence: existing?.lastAcknowledgedSequence || 0,
      versionVector: existing?.versionVector || { [dbDevice.deviceId]: 0 },
      registeredAt: dbDevice.createdAt.toISOString(),
      revokedAt: dbDevice.revokedAt?.toISOString() || null,
      revocationReason: dbDevice.revocationReason || null,
    };
  }

  /**
   * Registers a new device or updates an existing device identity record
   */
  static async registerDevice(data: {
    deviceId: string;
    installationId?: string;
    deviceName: string;
    tenantId: string;
    branchId: string;
    userId: string;
    appVersion: string;
    schemaVersion?: number;
    initialSequence?: number;
    initialVector?: Record<string, number>;
  }): Promise<DeviceIdentity> {
    if (!data.deviceId || !data.tenantId || !data.branchId) {
      throw new Error("DEVICE_TENANT_AND_BRANCH_REQUIRED");
    }
    const databaseConnected = Boolean(prisma.isConnected && prisma.isConnected());
    const now = new Date();
    const cacheKey = this.getCacheKey(data.tenantId, data.deviceId);
    const cached = this.deviceCache.get(cacheKey);

    if (!databaseConnected) {
      if (process.env.NODE_ENV === "production") throw new Error("DEVICE_REGISTRATION_DATABASE_UNAVAILABLE");
      if (cached?.status === "REVOKED") throw new Error("DEVICE_REVOKED");
      if (cached?.status === "SUSPENDED") throw new Error("DEVICE_SUSPENDED");
      const memoryRecord: DeviceIdentity = {
        deviceId: data.deviceId,
        installationId: data.installationId || cached?.installationId || "INST-" + data.deviceId,
        deviceName: data.deviceName || "Unidentified POS Device",
        tenantId: data.tenantId,
        branchId: data.branchId,
        userId: data.userId,
        lastSeenAt: now.toISOString(),
        appVersion: data.appVersion || "1.0.0",
        schemaVersion: data.schemaVersion || cached?.schemaVersion || SYNC_PROTOCOL_VERSION,
        status: "ACTIVE",
        syncHealth: "HEALTHY",
        lastSyncedSequence: data.initialSequence || cached?.lastSyncedSequence || 0,
        lastAcknowledgedSequence: data.initialSequence || cached?.lastAcknowledgedSequence || 0,
        versionVector: data.initialVector || cached?.versionVector || { [data.deviceId]: 0 },
        registeredAt: cached?.registeredAt || now.toISOString(),
        revokedAt: cached?.revokedAt || null,
        revocationReason: cached?.revocationReason || null,
      };
      this.deviceCache.set(cacheKey, memoryRecord);
      return memoryRecord;
    }

    const existing = await prisma.deviceRegistration.findUnique({ where: { deviceId: data.deviceId } });

    if (existing && existing.tenantId !== data.tenantId) {
      throw new Error("DEVICE_ID_TENANT_CONFLICT");
    }
    if (existing && existing.branchId !== data.branchId) {
      throw new Error("DEVICE_ID_BRANCH_CONFLICT");
    }

    const existingDevice = existing ? this.fromDatabaseRecord(existing, cached) : cached;
    if (existingDevice?.status === "REVOKED") throw new Error("DEVICE_REVOKED");
    if (existingDevice?.status === "SUSPENDED") throw new Error("DEVICE_SUSPENDED");

    // Use CREATE for first registration so a concurrent request from another
    // tenant cannot turn an upsert into a cross-tenant metadata update.
    let persisted;
    try {
      persisted = existing
        ? await prisma.deviceRegistration.update({
            where: { deviceId: data.deviceId },
            data: { deviceName: data.deviceName, appVersion: data.appVersion, lastSync: now },
          })
        : await prisma.deviceRegistration.create({
            data: {
              deviceId: data.deviceId,
              deviceName: data.deviceName,
              tenantId: data.tenantId,
              branchId: data.branchId,
              appVersion: data.appVersion,
              status: "ACTIVE",
              lastSync: now,
              createdAt: now,
            },
          });
    } catch (error: any) {
      if (error?.code === "P2002") throw new Error("DEVICE_ID_CONFLICT");
      throw error;
    }

    const record: DeviceIdentity = {
      deviceId: persisted.deviceId,
      installationId: data.installationId || existingDevice?.installationId || "INST-" + data.deviceId,
      deviceName: persisted.deviceName,
      tenantId: persisted.tenantId,
      branchId: persisted.branchId,
      userId: data.userId,
      lastSeenAt: persisted.lastSync.toISOString(),
      appVersion: persisted.appVersion || "1.0.0",
      schemaVersion: data.schemaVersion || existingDevice?.schemaVersion || SYNC_PROTOCOL_VERSION,
      status: persisted.status as DeviceStatus,
      syncHealth: "HEALTHY",
      lastSyncedSequence: data.initialSequence || existingDevice?.lastSyncedSequence || 0,
      lastAcknowledgedSequence: data.initialSequence || existingDevice?.lastAcknowledgedSequence || 0,
      versionVector: data.initialVector || existingDevice?.versionVector || { [data.deviceId]: 0 },
      registeredAt: persisted.createdAt.toISOString(),
      revokedAt: persisted.revokedAt?.toISOString() || null,
      revocationReason: persisted.revocationReason || null,
    };
    this.deviceCache.set(cacheKey, record);
    return record;
  }

  /**
   * Retrieves device record with dynamically computed sync health
   */
  static async getDevice(tenantId: string, deviceId: string): Promise<DeviceIdentity | (DeviceIdentity & { lastSeen: string }) | null> {
    const cacheKey = this.getCacheKey(tenantId, deviceId);
    let dev = this.deviceCache.get(cacheKey);

    if (prisma.isConnected && prisma.isConnected()) {
      const dbDevice = await prisma.deviceRegistration.findFirst({ where: { tenantId, deviceId } });
      if (!dbDevice) return null;
      dev = this.fromDatabaseRecord(dbDevice, dev);
      this.deviceCache.set(cacheKey, dev);
    } else if (process.env.NODE_ENV === "production") {
      return null;
    }

    if (!dev) return null;
    const now = Date.now();
    const lastSeenMs = new Date(dev.lastSeenAt).getTime();
    const ageSeconds = Math.max(0, (now - lastSeenMs) / 1000);
    let health: "HEALTHY" | "DEGRADED" | "UNHEALTHY" | "STALE" = "HEALTHY";
    const sequenceLag = Math.max(0, (dev.lastSyncedSequence || 0) - (dev.lastAcknowledgedSequence || 0));

    if (dev.status === "REVOKED" || dev.status === "SUSPENDED") {
      health = "UNHEALTHY";
    } else if (sequenceLag > 100) {
      health = "DEGRADED";
    } else if (ageSeconds > 3600) {
      health = "UNHEALTHY";
      if (dev.status === "ACTIVE") dev.status = "OFFLINE";
    } else if (ageSeconds > 600) {
      health = "STALE";
      if (dev.status === "ACTIVE") dev.status = "STALE";
    } else if (ageSeconds > 120 || sequenceLag > 20) {
      health = "DEGRADED";
    }

    dev.syncHealth = health;
    const lastSeenStr = dev.lastSeenAt instanceof Date ? dev.lastSeenAt.toISOString() : String(dev.lastSeenAt || new Date().toISOString());
    return { ...dev, lastSeen: lastSeenStr };
  }

  /**
   * Verifies if a device is allowed to synchronize
   */
  static async verifyDevice(tenantId: string, deviceId: string, branchId?: string | null): Promise<{
    allowed: boolean;
    status: DeviceStatus;
    reason?: string;
    device?: DeviceIdentity;
  }> {
    if (!tenantId || !deviceId) {
      return { allowed: false, status: "UNKNOWN", reason: "TRUSTED_DEVICE_ID_REQUIRED" };
    }
    if (!prisma.isConnected || !prisma.isConnected()) {
      if (process.env.NODE_ENV === "production") {
        return { allowed: false, status: "UNKNOWN", reason: "DEVICE_AUTHORITY_UNAVAILABLE" };
      }
      const cached = this.deviceCache.get(this.getCacheKey(tenantId, deviceId));
      if (!cached) return { allowed: true, status: "UNKNOWN" };
      if (branchId !== undefined && (cached.branchId || null) !== branchId) {
        return { allowed: false, status: "UNKNOWN", reason: "DEVICE_BRANCH_MISMATCH", device: cached };
      }
      if (cached.status === "REVOKED" || cached.status === "SUSPENDED") {
        return { allowed: false, status: cached.status, reason: cached.revocationReason || undefined, device: cached };
      }
      return { allowed: true, status: cached.status, device: cached };
    }

    try {
      // PostgreSQL is authoritative on every sync authorization. Cache entries
      // are presentation/sequence hints only and can never override revocation.
      const dbDevice = await prisma.deviceRegistration.findFirst({
        where: { tenantId, deviceId },
      });
      if (!dbDevice) {
        if (process.env.NODE_ENV !== "production") {
          return { allowed: true, status: "UNKNOWN" };
        }
        return { allowed: false, status: "UNKNOWN", reason: "DEVICE_NOT_REGISTERED" };
      }

      const cacheKey = this.getCacheKey(tenantId, deviceId);
      const device = this.fromDatabaseRecord(dbDevice, this.deviceCache.get(cacheKey));
      this.deviceCache.set(cacheKey, device);

      // A device is bound to one tenant/branch pair; user membership cannot rebind it.
      if (branchId !== undefined && (device.branchId || null) !== branchId) {
        return { allowed: false, status: "UNKNOWN", reason: "DEVICE_BRANCH_MISMATCH", device };
      }

      if (device.status === "REVOKED") {
        return {
          allowed: false,
          status: "REVOKED",
          reason: device.revocationReason || "تم إيقاف والغاء اعتماد هذا الجهاز من قبل إدارة أمن النظام.",
          device,
        };
      }
      if (device.status === "SUSPENDED") {
        return {
          allowed: false,
          status: "SUSPENDED",
          reason: device.revocationReason || "تم تعليق هذا الجهاز مؤقتاً لمراجعة صلاحيات الأمان.",
          device,
        };
      }
      return { allowed: device.status === "ACTIVE", status: device.status, device };
    } catch (error: any) {
      console.error("[DeviceService] Device authorization lookup failed closed:", error?.message || error);
      return { allowed: false, status: "UNKNOWN", reason: "DEVICE_AUTHORITY_UNAVAILABLE" };
    }
  }

  /**
   * Updates lastSeen heartbeat for a device
   */
  static touchDevice(tenantId: string, deviceId: string): void {
    const cacheKey = this.getCacheKey(tenantId, deviceId);
    const existing = this.deviceCache.get(cacheKey);
    if (existing) {
      existing.lastSeenAt = new Date().toISOString();
      this.deviceCache.set(cacheKey, existing);
    }
  }

  /**
   * Records heartbeat explicitly
   */
  static async recordHeartbeat(tenantId: string, deviceId: string): Promise<void> {
    this.touchDevice(tenantId, deviceId);
  }

  /**
   * Updates device operational status (e.g. security revocation or suspension)
   */
  static async updateDeviceStatus(
    tenantId: string,
    deviceId: string,
    status: DeviceStatus,
    reason?: string,
    branchId?: string,
  ): Promise<DeviceIdentity | null> {
    if (!["ACTIVE", "REVOKED", "SUSPENDED"].includes(status)) {
      throw new Error("INVALID_DEVICE_STATUS");
    }
    if (!prisma.isConnected || !prisma.isConnected()) {
      if (process.env.NODE_ENV === "production") throw new Error("DEVICE_AUTHORITY_UNAVAILABLE");
      const cacheKey = this.getCacheKey(tenantId, deviceId);
      const cached = this.deviceCache.get(cacheKey);
      if (!cached || (branchId && cached.branchId !== branchId)) return null;
      cached.status = status;
      cached.revokedAt = status === "REVOKED" ? new Date().toISOString() : null;
      cached.revocationReason = status === "ACTIVE" ? null : (reason || "Security Policy");
      this.deviceCache.set(cacheKey, cached);
      return cached;
    }

    const existing = await prisma.deviceRegistration.findFirst({
      where: { tenantId, deviceId, ...(branchId ? { branchId } : {}) },
    });
    if (!existing) return null;

    const now = new Date();
    const persisted = await prisma.deviceRegistration.update({
      where: { deviceId },
      data: {
        status,
        revokedAt: status === "REVOKED" ? now : null,
        revocationReason: status === "ACTIVE" ? null : (reason || (status === "REVOKED" ? "Security Policy Revocation" : "Suspension Policy")),
      },
    });

    const cacheKey = this.getCacheKey(tenantId, deviceId);
    const device = this.fromDatabaseRecord(persisted, this.deviceCache.get(cacheKey));
    this.deviceCache.set(cacheKey, device);
    return device;
  }

  /**
   * Quick security check for device authorization
   */
  static async getDeviceSecurityStatus(tenantId: string, deviceId: string): Promise<{
    isAuthorized: boolean;
    status: DeviceStatus;
    reason?: string;
  }> {
    const verification = await this.verifyDevice(tenantId, deviceId);
    return {
      isAuthorized: verification.allowed,
      status: verification.status,
      reason: verification.reason,
    };
  }

  /**
   * List all registered devices for a given tenant or all tenants if '*'
   */
  static async getTenantDevices(tenantId: string, branchId?: string): Promise<DeviceIdentity[]> {
    if (!tenantId) throw new Error("TENANT_SCOPED_DEVICE_LIST_REQUIRED");
    if (!prisma.isConnected || !prisma.isConnected()) {
      if (process.env.NODE_ENV === "production") throw new Error("DEVICE_AUTHORITY_UNAVAILABLE");
      return Array.from(this.deviceCache.values()).filter((device) =>
        (tenantId === "*" || device.tenantId === tenantId) && (!branchId || device.branchId === branchId)
      );
    }
    const platformWide = tenantId === "*";
    const rows = await prisma.deviceRegistration.findMany({
      where: platformWide ? {} : { tenantId, ...(branchId ? { branchId } : {}) },
      orderBy: { lastSync: "desc" },
    });
    return rows.map((row) => {
      const key = this.getCacheKey(row.tenantId, row.deviceId);
      const device = this.fromDatabaseRecord(row, this.deviceCache.get(key));
      this.deviceCache.set(key, device);
      return device;
    });
  }

  /**
   * Updates last synced sequence cursor and acknowledged sequence for a device
   */
  static updateDeviceSequence(
    tenantId: string,
    deviceId: string,
    params: { syncedSequence?: number; ackSequence?: number }
  ): DeviceIdentity | null {
    const cacheKey = this.getCacheKey(tenantId, deviceId);
    const device = this.deviceCache.get(cacheKey);
    if (!device) return null;

    if (params.syncedSequence !== undefined) {
      device.lastSyncedSequence = Math.max(device.lastSyncedSequence || 0, params.syncedSequence);
    }
    if (params.ackSequence !== undefined) {
      device.lastAcknowledgedSequence = Math.max(device.lastAcknowledgedSequence || 0, params.ackSequence);
    }
    device.lastSeenAt = new Date().toISOString();
    this.deviceCache.set(cacheKey, device);
    return device;
  }

  /**
   * Updates or merges the version vector for a device
   */
  static updateVersionVector(
    tenantId: string,
    deviceId: string,
    vector: Record<string, number>
  ): DeviceIdentity | null {
    const cacheKey = this.getCacheKey(tenantId, deviceId);
    const device = this.deviceCache.get(cacheKey);
    if (!device) return null;

    device.versionVector = {
      ...(device.versionVector || {}),
      ...vector
    };
    device.lastSeenAt = new Date().toISOString();
    this.deviceCache.set(cacheKey, device);
    return device;
  }

  /**
   * Explicitly sets device sync health
   */
  static setDeviceHealth(
    tenantId: string,
    deviceId: string,
    health: "HEALTHY" | "DEGRADED" | "UNHEALTHY" | "STALE"
  ): DeviceIdentity | null {
    const cacheKey = this.getCacheKey(tenantId, deviceId);
    const device = this.deviceCache.get(cacheKey);
    if (!device) return null;

    device.syncHealth = health;
    this.deviceCache.set(cacheKey, device);
    return device;
  }
}
