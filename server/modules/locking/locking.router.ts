// server/modules/locking/locking.router.ts
import { Router, Response } from "express";
import { authenticateToken, requireRoles, AuthenticatedRequest } from "../../middleware/auth.middleware.js";
import { requireLockTypePermission } from "../../middleware/permission.middleware.js";
import { Role } from "@prisma/client";
import { LockingService } from "./locking.service.js";
import { prisma } from "../../database/prisma.js";
import { AuthorizationService } from "../../services/rbac/authorization.service.js";

export const lockingRouter = Router();
lockingRouter.use(authenticateToken);

interface TrustedLockScope { tenantId: string; branchId: string; userId: string; }

async function resolveTrustedLockScope(req: AuthenticatedRequest, requestedBranchId?: unknown): Promise<TrustedLockScope | null> {
  const tenantId = req.user?.tenantId?.trim();
  const userId = req.user?.userId?.trim();
  const requestTenantId = (req as any).tenantId;
  if (!tenantId || !userId || (requestTenantId && requestTenantId !== tenantId)) return null;
  const sessionBranchId = req.user?.branchId?.trim() || await AuthorizationService.resolveDefaultBranchId(tenantId, userId);
  const branchId = typeof requestedBranchId === "string" && requestedBranchId.trim() ? requestedBranchId.trim() : sessionBranchId;
  if (!sessionBranchId || !branchId || branchId !== sessionBranchId) return null;
  const [branch, membership] = await Promise.all([
    prisma.branch.findFirst({ where: { id: branchId, tenantId, isActive: true }, select: { id: true } }),
    prisma.branchUser.findFirst({ where: { userId, tenantId, branchId }, select: { id: true } })
  ]);
  if (!branch || !membership) return null;
  return { tenantId, branchId, userId };
}

lockingRouter.post("/acquire", requireLockTypePermission(), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { key, branchId, ttl, lockType, idempotencyKey } = req.body;
    const scope = await resolveTrustedLockScope(req, branchId);
    if (!scope) return res.status(403).json({ error: "LOCK_TENANT_BRANCH_SCOPE_FORBIDDEN" });
    if (!key || !lockType) return res.status(400).json({ error: "MISSING_PARAMETERS", message: "Key and lockType are required." });
    const lock = await LockingService.acquireLock({
      tenantId: scope.tenantId, key, branchId: scope.branchId,
      ttl: ttl ? parseInt(ttl, 10) : undefined, lockType, idempotencyKey, ownerId: scope.userId
    });
    if (!lock) return res.status(200).json({ acquired: false, message: `Lock conflict detected on key: '${key}'. Unable to secure resource.` });
    return res.status(200).json({ acquired: true, lock });
  } catch (err: any) {
    console.error("[LOCK-API] Acquire crash:", err);
    return res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: err.message });
  }
});

lockingRouter.post("/release", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { key, lockId, branchId } = req.body;
    const scope = await resolveTrustedLockScope(req, branchId);
    if (!scope) return res.status(403).json({ error: "LOCK_TENANT_BRANCH_SCOPE_FORBIDDEN" });
    if (!key || !lockId) return res.status(400).json({ error: "MISSING_PARAMETERS", message: "Key and lockId are required." });
    const released = await LockingService.releaseLock(scope.tenantId, key, lockId, scope.branchId, scope.userId);
    return res.status(200).json({ released });
  } catch (err: any) {
    console.error("[LOCK-API] Release error:", err);
    return res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: err.message });
  }
});

lockingRouter.post("/extend", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { key, lockId, branchId, ttl } = req.body;
    const scope = await resolveTrustedLockScope(req, branchId);
    if (!scope) return res.status(403).json({ error: "LOCK_TENANT_BRANCH_SCOPE_FORBIDDEN" });
    const parsedTtl = Number.parseInt(String(ttl), 10);
    if (!key || !lockId || !Number.isFinite(parsedTtl) || parsedTtl <= 0) return res.status(400).json({ error: "MISSING_PARAMETERS", message: "Key, lockId, and a positive ttl are required." });
    const extended = await LockingService.extendLock(scope.tenantId, key, lockId, scope.branchId, parsedTtl, scope.userId);
    return res.status(200).json({ extended });
  } catch (err: any) {
    console.error("[LOCK-API] Extension error:", err);
    return res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: err.message });
  }
});

lockingRouter.get("/check/:key", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { key } = req.params;
    const scope = await resolveTrustedLockScope(req, req.query.branchId);
    if (!scope) return res.status(403).json({ error: "LOCK_TENANT_BRANCH_SCOPE_FORBIDDEN" });
    if (!key) return res.status(400).json({ error: "MISSING_PARAMETERS", message: "key is required." });
    const locked = await LockingService.isLocked(scope.tenantId, key, scope.branchId);
    return res.status(200).json({ locked });
  } catch (err: any) { return res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: err.message }); }
});

lockingRouter.get("/active", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const scope = await resolveTrustedLockScope(req, req.query.branchId);
    if (!scope) return res.status(403).json({ error: "LOCK_TENANT_BRANCH_SCOPE_FORBIDDEN" });
    const locks = await LockingService.getActiveLocks(scope.tenantId, scope.branchId);
    return res.status(200).json({ locks });
  } catch (err: any) { return res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: err.message }); }
});

lockingRouter.post("/recover", requireRoles([Role.ADMIN]), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { branchId, key } = req.body;
    const scope = await resolveTrustedLockScope(req, branchId);
    if (!scope) return res.status(403).json({ error: "LOCK_TENANT_BRANCH_SCOPE_FORBIDDEN" });
    const recoveredCount = await LockingService.recoverLocks(scope.tenantId, scope.branchId, key);
    return res.status(205).json({ success: true, recoveredCount, message: `Sweep finished. Recovered ${recoveredCount} locked scopes.` });
  } catch (err: any) { return res.status(500).json({ error: "INTERNAL_SERVER_ERROR", message: err.message }); }
});
