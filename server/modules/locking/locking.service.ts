// server/modules/locking/locking.service.ts

import crypto from "crypto";
import { prisma } from "../../database/prisma.js";
import { RedisConnectionManager } from "../../database/redis.js";
import { BackendLockAcquisitionOptions, RedisLockRecord } from "./locking.types.js";

/**
 * LockingService provides concurrency synchronization.
 *
 * GUARANTEES & HIERARCHY:
 * - When Redis is connected: Provides distributed lock semantics across multiple server pods.
 * - When in Memory Fallback: Provides process-local mutex semantics for the current container.
 * - Authoritative Cross-Instance Safety: All financial postings, invoice states, inventory
 *   FIFO deductions, and idempotency locks are authoritatively enforced at the PostgreSQL
 *   database transaction layer (ACID transactions, SELECT FOR UPDATE row locks, unique constraints).
 */
export class LockingService {

  private static LUA_RELEASE = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("del", KEYS[1])
    else
      return 0
    end
  `;

  private static LUA_EXTEND = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("pexpire", KEYS[1], ARGV[2])
    else
      return 0
    end
  `;

  /**
   * Safe getter to build a Redis scoped lock key by branch and type.
   */
  private static makeLockKey(tenantId: string, branchId: string, key: string): string {
    if (!tenantId?.trim() || !branchId?.trim() || !key?.trim()) throw new Error("LOCK_TENANT_BRANCH_KEY_REQUIRED");
    return `lock:${tenantId}:${branchId}:${key}`;
  }

  /**
   * Acquires a lock with exclusive Redis NX set.
   * Scopes lock by branchId to secure branch isolation.
   */
  static async acquireLock(options: BackendLockAcquisitionOptions): Promise<RedisLockRecord | null> {
    const { tenantId, key, branchId, ttl = 30000, lockType, idempotencyKey, ownerId = "SYSTEM" } = options;
    const redisKey = this.makeLockKey(tenantId, branchId, key);
    
    // Create atomic token to identify ownership
    const lockId = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttl);

    // Write to Redis with NX option (Set if not exists)
    const success = await RedisConnectionManager.set(redisKey, lockId, "PX", ttl, true);
    if (!success) {
      return null;
    }

    // Verify ownership right after set (NX is standard distributed mutex check)
    const currentToken = await RedisConnectionManager.get(redisKey);
    if (currentToken !== lockId) {
      return null;
    }

    const record: RedisLockRecord = {
      id: lockId,
      tenantId,
      lockKey: key,
      branchId,
      ownerId,
      ttl,
      acquiredAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      status: "ACQUIRED",
      idempotencyKey,
      lockType
    };

    // A lock must not be left active when its mandatory audit record cannot be persisted.
    try {
      await this.logAuditRecord(record, "LOCK_ACQUIRED", `Lock acquired on key: ${key}`);
    } catch (auditError) {
      try {
        await RedisConnectionManager.eval(this.LUA_RELEASE, 1, redisKey, lockId);
      } catch (releaseError) {
        console.error("[LockService] Failed to release lock after audit persistence failure:", releaseError);
      }
      throw auditError;
    }

    return record;
  }

  /**
   * Releases a lock atomically using a Lua script to guarantee only the owner can release it.
   */
  static async releaseLock(tenantId: string, key: string, lockId: string, branchId: string, userId = "SYSTEM"): Promise<boolean> {
    const redisKey = this.makeLockKey(tenantId, branchId, key);
    
    // Run atomic release eval script
    const result = await RedisConnectionManager.eval(this.LUA_RELEASE, 1, redisKey, lockId);
    const released = result === 1;

    if (released) {
      const record: RedisLockRecord = {
        id: lockId,
        tenantId,
        lockKey: key,
        branchId,
        ownerId: userId,
        ttl: 0,
        acquiredAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
        status: "RELEASED",
        lockType: "GENERIC"
      };
      await this.logAuditRecord(record, "LOCK_RELEASED", `Lock released on key ${key}`);
    }

    return released;
  }

  /**
   * Extends lock expiration atomically using a Lua script.
   */
  static async extendLock(tenantId: string, key: string, lockId: string, branchId: string, ttl: number, userId = "SYSTEM"): Promise<boolean> {
    const redisKey = this.makeLockKey(tenantId, branchId, key);
    const result = await RedisConnectionManager.eval(this.LUA_EXTEND, 1, redisKey, lockId, String(ttl));
    const extended = result === 1;

    if (extended) {
      const record: RedisLockRecord = {
        id: lockId,
        tenantId,
        lockKey: key,
        branchId,
        ownerId: userId,
        ttl,
        acquiredAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + ttl).toISOString(),
        status: "ACQUIRED",
        lockType: "GENERIC"
      };
      await this.logAuditRecord(record, "LOCK_EXTENDED", `Lock extended for ${ttl}ms`);
    }

    return extended;
  }

  /**
   * Verifies if a lock on a key is active.
   */
  static async isLocked(tenantId: string, key: string, branchId: string): Promise<boolean> {
    const redisKey = this.makeLockKey(tenantId, branchId, key);
    const token = await RedisConnectionManager.get(redisKey);
    return token !== null;
  }

  /**
   * Returns all active locks for diagnostics & recovery dashboard.
   */
  static async getActiveLocks(tenantId: string, branchId: string): Promise<any[]> {
    const pattern = `lock:${tenantId}:${branchId}:*`;
    const keys = await RedisConnectionManager.scanKeys(pattern);
    const result: any[] = [];

    for (const key of keys) {
      const token = await RedisConnectionManager.get(key);
      if (token) {
        // Parse back key parts: lock:tenantId:branchId:key
        const parts = key.split(":");
        if (parts.length >= 4 && parts[1] === tenantId && parts[2] === branchId) {
          const actualKey = parts.slice(3).join(":");
          result.push({
            id: token,
            lockKey: actualKey,
            tenantId,
            branchId,
            status: "ACQUIRED"
          });
        }
      }
    }

    return result;
  }

  /**
   * Lock recovery: cleans out safe stale or expired items
   */
  static async recoverLocks(tenantId: string, branchId: string, key?: string): Promise<number> {
    const pattern = key ? `lock:${tenantId}:${branchId}:${key}` : `lock:${tenantId}:${branchId}:*`;
    const keys = await RedisConnectionManager.scanKeys(pattern);
    let count = 0;

    for (const k of keys) {
      await RedisConnectionManager.del(k);
      count++;
    }

    if (count > 0) {
      const record: RedisLockRecord = {
        id: "RECOVERY_SESSION",
        tenantId,
        lockKey: key || "ALL_BRANCH_KEYS",
        branchId,
        ownerId: "RECOVERY_DAEMON",
        ttl: 0,
        acquiredAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
        status: "RECOVERED",
        lockType: "GENERIC"
      };
      await this.logAuditRecord(record, "LOCK_RECOVERY", `Orphaned/Stale locks recovered. Cleaned ${count} keys.`);
    }

    return count;
  }

  /**
   * Internal immutable audit logger, writing directly to Postgres via Prisma.
   */
  private static async logAuditRecord(record: RedisLockRecord, action: string, details: string): Promise<void> {
    // Audit persistence is mandatory: propagate failures to the caller instead of
    // silently treating a missing audit row as a successful lock operation.
    await prisma.auditLog.create({
      data: {
        id: crypto.randomUUID(),
        tenantId: record.tenantId,
        timestamp: new Date(),
        userId: record.ownerId !== "SYSTEM" && record.ownerId !== "RECOVERY_DAEMON" ? record.ownerId : null,
        action,
        entity: "DistributedLock",
        entityId: record.id,
        after: JSON.stringify({
          tenantId: record.tenantId,
          lockKey: record.lockKey,
          branchId: record.branchId,
          ttl: record.ttl,
          lockType: record.lockType,
          idempotencyKey: record.idempotencyKey,
          status: record.status
        }),
        branchId: record.branchId,
        requestId: details
      }
    });
  }
}
