// server/services/rbac/rbac-audit.helper.ts
import { prisma } from "../../database/prisma.js";

export type RbacAuditAction = "CREATE" | "UPDATE" | "DELETE" | "LOGIN" | "LOGOUT" | "SYNC";

export interface RbacAuditInput {
  tenantId?: string | null;
  branchId?: string | null;
  userId?: string | null;
  action: RbacAuditAction;
  entity: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  ipAddress?: string | null;
  requestId?: string | null;
}

/**
 * Writes an immutable RBAC audit record. When a transaction client is supplied,
 * the insert is strict and any failure propagates so the caller rolls back the
 * associated permission mutation. Legacy non-transactional callers remain
 * best-effort for backward compatibility.
 */
export async function recordRbacAuditLog(input: RbacAuditInput, tx?: any): Promise<void> {
  const dbClient = tx ?? prisma;
  const auditModel = dbClient?.auditLog;
  if (tx) {
    if (!auditModel || typeof auditModel.create !== "function") {
      throw new Error("RBAC_AUDIT_PERSISTENCE_UNAVAILABLE");
    }
    await auditModel.create({
      data: {
        tenantId: input.tenantId ?? null,
        branchId: input.branchId ?? null,
        userId: input.userId ?? null,
        action: input.action,
        entity: input.entity,
        entityId: input.entityId,
        before: input.before !== undefined ? JSON.stringify(input.before) : null,
        after: input.after !== undefined ? JSON.stringify(input.after) : null,
        ipAddress: input.ipAddress ?? null,
        requestId: input.requestId ?? null
      }
    });
    return;
  }

  // Legacy non-transactional callers retain their existing best-effort behavior.
  try {
    if (!prisma.isConnected || !prisma.isConnected()) return;
    if (!auditModel || typeof auditModel.create !== "function") return;
    await auditModel.create({
      data: {
        tenantId: input.tenantId ?? null,
        branchId: input.branchId ?? null,
        userId: input.userId ?? null,
        action: input.action,
        entity: input.entity,
        entityId: input.entityId,
        before: input.before !== undefined ? JSON.stringify(input.before) : null,
        after: input.after !== undefined ? JSON.stringify(input.after) : null,
        ipAddress: input.ipAddress ?? null,
        requestId: input.requestId ?? null
      }
    });
  } catch (err) {
    if (process.env.NODE_ENV !== "test") {
      console.warn("[RBAC Audit] Failed to write audit entry:", (err as Error).message);
    }
  }
}
