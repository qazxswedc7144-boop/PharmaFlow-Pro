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
 * Safely writes an immutable audit log record when PostgreSQL is connected.
 * Never throws so unit tests with partial Prisma mocks or transient DB hiccups
 * do not break primary authorization or user-management flows.
 */
export async function recordRbacAuditLog(input: RbacAuditInput): Promise<void> {
  try {
    if (!prisma.isConnected || !prisma.isConnected()) return;
    const auditModel = (prisma as any).auditLog;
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
    // Non-fatal: audit logging must never crash an authorization decision.
    if (process.env.NODE_ENV !== "test") {
      console.warn("[RBAC Audit] Failed to write audit entry:", (err as Error).message);
    }
  }
}
