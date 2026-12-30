// server/routes/organization.routes.ts
import { Router, Response } from "express";
import bcrypt from "bcryptjs";
import { verifyPasswordHash } from "../security/passwordHash.js";
import { authenticateToken, AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { requirePermission } from "../middleware/permission.middleware.js";
import crypto from "crypto";
import { prisma } from "../database/prisma.js";
import { RoleService } from "../services/rbac/role.service.js";
import { PermissionService } from "../services/rbac/permission.service.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { GrantCeilingService, GrantCeilingError } from "../services/rbac/grant-ceiling.service.js";
import { SaasService } from "../modules/saas/saas.service.js";
import { recordRbacAuditLog } from "../services/rbac/rbac-audit.helper.js";

const router = Router();

const ASSIGNABLE_TENANT_ROLES = new Set([
  "TENANT_ADMIN",
  "ADMIN",
  "ACCOUNTANT",
  "PHARMACIST",
  "CASHIER",
  "AUDITOR",
  "INVENTORY_MANAGER"
]);
const ELEVATED_TENANT_ROLES = new Set(["OWNER", "TENANT_ADMIN", "ADMIN"]);

const DEFAULT_MAIN_CASHBOX = {
  id: "cashbox-main",
  name: "الصندوق الرئيسي",
  branchId: null as string | null,
  isActive: true
};

class CashboxStoreUnavailableError extends Error {
  public readonly status = 503;
  constructor(message = "خدمة الصناديق غير متاحة حالياً بسبب تعطل مخزن التدقيق.") {
    super(message);
    this.name = "CashboxStoreUnavailableError";
  }
}

class CashboxScopeError extends Error {
  public readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "CashboxScopeError";
    this.status = status;
  }
}

function assertAuditLogReadAvailable(): any {
  if (!prisma.isConnected || !prisma.isConnected()) {
    throw new CashboxStoreUnavailableError("قاعدة البيانات غير متاحة حالياً");
  }
  const auditModel = (prisma as any)?.auditLog;
  if (!auditModel || typeof auditModel.findMany !== "function") {
    throw new CashboxStoreUnavailableError("مخزن التدقيق غير متاح لقراءة الصناديق حالياً");
  }
  return auditModel;
}

async function persistCashboxAuditEntry(
  dbClient: any,
  input: {
    tenantId: string;
    branchId: string | null;
    userId: string | null;
    action: "CREATE" | "UPDATE";
    entity: "CashboxDefinition" | "UserCashboxAssignment";
    entityId: string;
    after: unknown;
    ipAddress?: string | null;
  }
): Promise<void> {
  if (!prisma.isConnected || !prisma.isConnected()) {
    throw new CashboxStoreUnavailableError("قاعدة البيانات غير متاحة حالياً");
  }
  const auditModel = dbClient?.auditLog;
  if (!auditModel || typeof auditModel.create !== "function") {
    throw new CashboxStoreUnavailableError("مخزن التدقيق غير متاح لحفظ بيانات الصندوق حالياً");
  }
  try {
    await auditModel.create({
      data: {
        tenantId: input.tenantId,
        branchId: input.branchId,
        userId: input.userId,
        action: input.action,
        entity: input.entity,
        entityId: input.entityId,
        before: null,
        after: JSON.stringify(input.after),
        ipAddress: input.ipAddress ?? null,
        requestId: null
      }
    });
  } catch (err: any) {
    throw new CashboxStoreUnavailableError(err?.message || "تعذر حفظ بيانات الصندوق في مخزن التدقيق");
  }
}

async function loadTenantCashboxes(
  tenantId: string,
  branchFilter?: string | null
): Promise<Array<{ id: string; name: string; branchId: string | null; isActive: boolean }>> {
  const auditModel = assertAuditLogReadAvailable();
  let logs: any[];
  try {
    logs = await auditModel.findMany({
      where: { tenantId, entity: "CashboxDefinition" },
      orderBy: { createdAt: "asc" },
      select: { entityId: true, after: true, branchId: true }
    });
  } catch (err: any) {
    throw new CashboxStoreUnavailableError(err?.message || "تعذر قراءة تعريفات الصناديق من قاعدة البيانات");
  }

  if (!Array.isArray(logs)) {
    throw new CashboxStoreUnavailableError("استجابة غير صالحة من مخزن الصناديق");
  }

  const result = new Map<string, { id: string; name: string; branchId: string | null; isActive: boolean }>();
  // Explicit approved default main cashbox is included only AFTER a successful DB read, never on error.
  result.set(DEFAULT_MAIN_CASHBOX.id, { ...DEFAULT_MAIN_CASHBOX });

  for (const log of logs) {
    if (!log?.entityId || typeof log?.after !== "string") {
      throw new CashboxStoreUnavailableError("سجل تعريف صندوق تالف في مخزن التدقيق");
    }
    let parsed: any;
    try {
      parsed = JSON.parse(log.after);
    } catch {
      throw new CashboxStoreUnavailableError("سجل JSON مشوّه لتعريف الصندوق في مخزن التدقيق");
    }
    if (!parsed || typeof parsed.name !== "string" || !parsed.name.trim()) {
      throw new CashboxStoreUnavailableError("بيانات تعريف الصندوق غير مكتملة في مخزن التدقيق");
    }
    const payloadBranchId = typeof parsed.branchId === "string" && parsed.branchId.trim() ? parsed.branchId.trim() : null;
    const columnBranchId = typeof log.branchId === "string" && log.branchId.trim() ? log.branchId.trim() : null;
    if (payloadBranchId && columnBranchId && payloadBranchId !== columnBranchId) {
      throw new CashboxStoreUnavailableError("تضارب في معرف الفرع لسجل الصندوق داخل مخزن التدقيق");
    }
    result.set(log.entityId, {
      id: log.entityId,
      name: parsed.name.trim(),
      branchId: payloadBranchId || columnBranchId || null,
      isActive: parsed.isActive !== false
    });
  }

  const all = Array.from(result.values());
  if (branchFilter) {
    return all.filter((c) => c.branchId === null || c.branchId === branchFilter);
  }
  return all;
}

async function loadUserCashboxAssignments(tenantId: string): Promise<Map<string, string>> {
  const auditModel = assertAuditLogReadAvailable();
  let logs: any[];
  try {
    logs = await auditModel.findMany({
      where: { tenantId, entity: "UserCashboxAssignment" },
      orderBy: { createdAt: "asc" },
      select: { entityId: true, after: true }
    });
  } catch (err: any) {
    throw new CashboxStoreUnavailableError(err?.message || "تعذر قراءة تعيينات الصناديق من قاعدة البيانات");
  }

  if (!Array.isArray(logs)) {
    throw new CashboxStoreUnavailableError("استجابة غير صالحة من مخزن تعيينات الصناديق");
  }

  const assignments = new Map<string, string>();
  for (const log of logs) {
    if (!log?.entityId || typeof log?.after !== "string") {
      throw new CashboxStoreUnavailableError("سجل تعيين صندوق تالف في مخزن التدقيق");
    }
    let parsed: any;
    try {
      parsed = JSON.parse(log.after);
    } catch {
      throw new CashboxStoreUnavailableError("سجل JSON مشوّه لتعيين الصندوق في مخزن التدقيق");
    }
    if (!parsed || typeof parsed.cashboxId !== "string" || !parsed.cashboxId.trim()) {
      throw new CashboxStoreUnavailableError("بيانات تعيين الصندوق غير مكتملة في مخزن التدقيق");
    }
    assignments.set(log.entityId, parsed.cashboxId.trim());
  }
  return assignments;
}

async function validateCashboxForBranch(tenantId: string, branchId: string, cashboxId: string): Promise<void> {
  const cashboxes = await loadTenantCashboxes(tenantId);
  const matched = cashboxes.find((c) => c.id === cashboxId && c.isActive);
  if (!matched) {
    throw new CashboxScopeError("الصندوق المحدد غير موجود أو لا يتبع المؤسسة الحالية.", 400);
  }
  if (matched.branchId !== null && matched.branchId !== branchId) {
    throw new CashboxScopeError("لا يمكن ربط الموظف بصندوق يتبع فرعاً آخر.", 403);
  }
}


async function isLastActiveTenantAdmin(tenantId: string, targetUserId: string, tx: any): Promise<boolean> {
  const tenantUserModel = tx?.tenantUser;
  if (!tenantUserModel || typeof tenantUserModel.findFirst !== "function" || typeof tenantUserModel.count !== "function") {
    throw new Error("TENANT_USER_MODEL_UNAVAILABLE");
  }
  const membership = await tenantUserModel.findFirst({
    where: { tenantId, userId: targetUserId },
    select: { role: true, isActive: true }
  });
  if (!membership || membership.isActive !== true || !ELEVATED_TENANT_ROLES.has(String(membership.role || "").toUpperCase())) {
    return false;
  }
  const activeAdmins = await tenantUserModel.count({
    where: { tenantId, isActive: true, role: { in: ["OWNER", "TENANT_ADMIN", "ADMIN"] } }
  });
  return activeAdmins <= 1;
}

async function isLastActiveTenantOwner(tenantId: string, targetUserId: string, tx: any): Promise<boolean> {
  const tenantUserModel = tx?.tenantUser;
  if (!tenantUserModel || typeof tenantUserModel.findFirst !== "function" || typeof tenantUserModel.count !== "function") {
    throw new Error("TENANT_USER_MODEL_UNAVAILABLE");
  }
  const membership = await tenantUserModel.findFirst({
    where: { tenantId, userId: targetUserId },
    select: { role: true, isActive: true }
  });
  if (!membership || membership.isActive !== true || String(membership.role || "").toUpperCase() !== "OWNER") return false;
  const activeOwners = await tenantUserModel.count({
    where: { tenantId, isActive: true, role: "OWNER" }
  });
  return activeOwners <= 1;
}

function sendGrantCeilingError(error: unknown, res: Response): boolean {
  if (!(error instanceof GrantCeilingError)) return false;
  res.status(error.statusCode).json({
    success: false, code: error.code, error: error.message, message: error.message,
    ...(error.missingPermissions ? { missingPermissions: error.missingPermissions } : {})
  });
  return true;
}

async function targetEffectivePermissions(tenantId: string, userId: string, branchId: string | null, tx: any): Promise<Set<string>> {
  if (typeof AuthorizationService.getUserEffectivePermissions !== "function") return new Set<string>();
  return AuthorizationService.getUserEffectivePermissions(tenantId, userId, null, branchId, { tx, bypassCache: true });
}

async function assertActorCanManageTargetInTransaction(actor: any, targetUserId: string, targetRole: string | null | undefined, tenantId: string, tx: any): Promise<void> {
  const role = String(targetRole || "").toUpperCase();
  if (role === "OWNER") await GrantCeilingService.assertActorCanManageTarget(actor, targetUserId, targetRole, tenantId, tx);
}
// Middleware chain
router.use(authenticateToken);
router.use(tenantContextMiddleware);

/**
 * GET /api/organization/dashboard
 * Summary stats for organization management
 */
router.get("/dashboard", requirePermission("organization.view"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).user || !(prisma as any).branch || !(prisma as any).tenant) {
      res.status(503).json({ success: false, error: "بيانات لوحة المؤسسة غير متاحة من الخادم" });
      return;
    }

    const [roles, userCount, branchCount, tenant, subscription] = await Promise.all([
      RoleService.getRoles(tenantId),
      (prisma as any).user.count({ where: { tenantUsers: { some: { tenantId } } } }),
      (prisma as any).branch.count({ where: { tenantId } }),
      (prisma as any).tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
      SaasService.getSubscriptionStatus(tenantId)
    ]);
    if (!tenant) {
      res.status(404).json({ success: false, error: "المؤسسة غير موجودة" });
      return;
    }

    res.json({
      success: true,
      data: {
        tenantId,
        tenantName: tenant.name,
        plan: subscription.plan,
        stats: {
          totalUsers: userCount,
          totalBranches: branchCount,
          totalRoles: roles.length,
          activePolicies: 0,
          complianceScore: 0
        },
        subscription: {
          status: subscription.subscriptionStatus,
          maxBranches: subscription.maxBranches,
          maxUsers: subscription.maxUsers,
          offlineSync: false,
          auditRetentionDays: 0
        }
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/organization/branches
 * Return authoritative branches belonging to the active tenant.
 */
router.get("/branches", requirePermission("branches.view"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).branch) {
      res.status(503).json({ success: false, error: "بيانات الفروع غير متاحة من الخادم" });
      return;
    }
    const branches = await (prisma as any).branch.findMany({
      where: { tenantId },
      orderBy: { name: "asc" },
      select: { id: true, tenantId: true, code: true, name: true, location: true, phone: true, isActive: true }
    });
    res.json({ success: true, data: branches });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/organization/branches
 * Create a tenant-owned branch.
 */
router.post("/branches", requirePermission("branches.create"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { code, name, location, phone } = req.body;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    if (typeof code !== "string" || !code.trim() || typeof name !== "string" || !name.trim()) {
      res.status(400).json({ success: false, error: "رمز الفرع واسمه مطلوبان" });
      return;
    }
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).$transaction) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
      return;
    }
    const created = await (prisma as any).$transaction(async (tx: any) => {
      const limits = await SaasService.getTenantPlanLimits(tenantId, tx, authReq.user?.userId);
      if (!limits.allowed) throw new Error(`SUBSCRIPTION_LIMIT:${limits.reason || "الاشتراك غير صالح."}`);
      const branchCount = await tx.branch.count({ where: { tenantId } });
      if (limits.maxBranches !== -1 && branchCount >= limits.maxBranches) {
        throw new Error(`SUBSCRIPTION_LIMIT:وصلت المؤسسة إلى الحد الأقصى للفروع في باقة ${limits.planCode} (${limits.maxBranches}). يرجى ترقية الاشتراك.`);
      }
      return tx.branch.create({
        data: {
          tenantId,
          code: code.trim(),
          name: name.trim(),
          location: typeof location === "string" ? location.trim() : null,
          phone: typeof phone === "string" ? phone.trim() : null,
          isActive: true
        },
        select: { id: true, tenantId: true, code: true, name: true, location: true, phone: true, isActive: true }
      });
    }, { isolationLevel: "Serializable" });
    res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    const targetField = error?.meta?.target;
    const isDuplicateCode = error?.code === "P2002" && (
      !targetField ||
      (Array.isArray(targetField) && targetField.includes("code")) ||
      String(targetField).includes("code")
    );
    if (isDuplicateCode) {
      res.status(409).json({
        success: false,
        error: "رمز الفرع مستخدم بالفعل، يرجى اختيار رمز آخر."
      });
      return;
    }
    const limited = String(error?.message || "").startsWith("SUBSCRIPTION_LIMIT:");
    res.status(limited ? 403 : 400).json({
      success: false,
      error: limited ? String(error.message).slice("SUBSCRIPTION_LIMIT:".length) : error.message
    });
  }
});

/**
 * PUT /api/organization/branches/:id
 * Update only a branch owned by the active tenant.
 */
router.put("/branches/:id", requirePermission("branches.update"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { id } = req.params;
    const { code, name, location, phone, isActive } = req.body;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    if (!id || (code !== undefined && (typeof code !== "string" || !code.trim())) ||
      (name !== undefined && (typeof name !== "string" || !name.trim())) ||
      (isActive !== undefined && typeof isActive !== "boolean")) {
      res.status(400).json({ success: false, error: "بيانات الفرع غير صالحة" });
      return;
    }
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).branch) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
      return;
    }
    const data: Record<string, unknown> = {};
    if (code !== undefined) data.code = code.trim();
    if (name !== undefined) data.name = name.trim();
    if (location !== undefined) data.location = typeof location === "string" ? location.trim() : null;
    if (phone !== undefined) data.phone = typeof phone === "string" ? phone.trim() : null;
    if (isActive !== undefined) data.isActive = isActive;
    const updated = await (prisma as any).branch.updateMany({ where: { id, tenantId }, data });
    if (!updated || updated.count === 0) {
      res.status(404).json({ success: false, error: "الفرع غير موجود" });
      return;
    }
    const branch = await (prisma as any).branch.findFirst({
      where: { id, tenantId },
      select: { id: true, tenantId: true, code: true, name: true, location: true, phone: true, isActive: true }
    });
    res.json({ success: true, data: branch });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});


/**
 * GET /api/organization/cashboxes
 * List tenant cashboxes (default main cashbox + custom definitions)
 */
router.get("/cashboxes", requirePermission("users.view"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const actorRole = String(authReq.user?.role || "").toUpperCase();
    const isTenantWideAdmin = ELEVATED_TENANT_ROLES.has(actorRole) || actorRole === "OWNER" || actorRole === "PLATFORM_OWNER";
    const sessionBranchId = typeof authReq.user?.branchId === "string" && authReq.user.branchId.trim() ? authReq.user.branchId.trim() : null;
    const requestedBranchId = typeof req.query?.branchId === "string" && req.query.branchId.trim() ? req.query.branchId.trim() : null;

    if (!isTenantWideAdmin && requestedBranchId && sessionBranchId && requestedBranchId !== sessionBranchId) {
      res.status(403).json({ success: false, error: "لا تملك صلاحية عرض صناديق فرع آخر." });
      return;
    }
    const effectiveBranchScope = isTenantWideAdmin ? requestedBranchId : sessionBranchId;
    const cashboxes = await loadTenantCashboxes(tenantId, effectiveBranchScope);
    res.json({ success: true, data: cashboxes });
  } catch (error: any) {
    const status = error instanceof CashboxStoreUnavailableError ? 503 : error instanceof CashboxScopeError ? error.status : 500;
    res.status(status).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/organization/cashboxes
 * Create a new tenant cashbox definition (persisted in PostgreSQL audit store)
 */
router.post("/cashboxes", requirePermission("users.create"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const cleanName = String(req.body?.name || "").trim();
    const requestedBranchId = typeof req.body?.branchId === "string" && req.body.branchId.trim() ? req.body.branchId.trim() : null;
    if (!cleanName) {
      res.status(400).json({ success: false, error: "اسم الصندوق مطلوب." });
      return;
    }

    const actorRole = String(authReq.user?.role || "").toUpperCase();
    const isTenantWideAdmin = ELEVATED_TENANT_ROLES.has(actorRole) || actorRole === "OWNER" || actorRole === "PLATFORM_OWNER";
    const sessionBranchId = typeof authReq.user?.branchId === "string" && authReq.user.branchId.trim() ? authReq.user.branchId.trim() : null;
    if (!isTenantWideAdmin && requestedBranchId && sessionBranchId && requestedBranchId !== sessionBranchId) {
      res.status(403).json({ success: false, error: "لا تملك صلاحية إنشاء صندوق لفرع آخر." });
      return;
    }
    const branchId = requestedBranchId || (!isTenantWideAdmin ? sessionBranchId : null);

    if (branchId) {
      const branchModel = (prisma as any)?.branch;
      if (!prisma.isConnected || !prisma.isConnected() || !branchModel || typeof branchModel.findFirst !== "function") {
        res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
        return;
      }
      const validBranch = await branchModel.findFirst({
        where: { id: branchId, tenantId, isActive: true },
        select: { id: true }
      });
      if (!validBranch) {
        res.status(404).json({ success: false, error: "الفرع المحدد غير موجود أو غير نشط أو لا يتبع المؤسسة." });
        return;
      }
    }

    const existing = await loadTenantCashboxes(tenantId);
    if (existing.some((c) => c.name.trim().toLowerCase() === cleanName.toLowerCase())) {
      res.status(409).json({ success: false, error: "اسم الصندوق مستخدم بالفعل، يرجى اختيار اسم آخر." });
      return;
    }

    const id = `cashbox-${crypto.randomUUID()}`;
    const created = { id, name: cleanName, branchId, isActive: true };
    await persistCashboxAuditEntry(prisma, {
      tenantId,
      branchId,
      userId: authReq.user?.userId || null,
      action: "CREATE",
      entity: "CashboxDefinition",
      entityId: id,
      after: created,
      ipAddress: req.ip || null
    });
    res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    const status = error instanceof CashboxStoreUnavailableError ? 503 : error instanceof CashboxScopeError ? error.status : 500;
    res.status(status).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/organization/users
 * List users for tenant
 */
router.get("/users", requirePermission("users.view"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;

    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }

    if (!prisma.isConnected || !prisma.isConnected() || !prisma.user) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
      return;
    }

    let usersList: any[] = [];
    try {
      usersList = await prisma.user.findMany({
        where: {
          tenantUsers: {
            some: { tenantId }
          }
        },
        select: {
          tenantUsers: { where: { tenantId }, select: { isActive: true, role: true } },
          id: true,
          username: true,
          role: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
          branchUsers: {
            where: { tenantId },
            select: {
              branchId: true,
              isDefault: true,
              branch: { select: { name: true } }
            }
          }
        }
      });
    } catch (err) {
      console.warn('[OrgRoutes] DB users fetch failed:', (err as Error).message);
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
      return;
    }

    // Attach roles, overrides, and cashbox assignments
    const cashboxAssignments = await loadUserCashboxAssignments(tenantId);
    const enriched = await Promise.all(
      usersList.map(async (u) => {
        const roles = await RoleService.getUserRoles(tenantId, u.id);
        const overrides = await RoleService.getUserPermissionOverrides(tenantId, u.id);
        const branchMembership = Array.isArray(u.branchUsers)
          ? (u.branchUsers.find((membership: any) => membership.isDefault) || u.branchUsers[0])
          : null;
        return {
          ...u,
          role: u.tenantUsers?.[0]?.role || u.role,
          isActive: u.tenantUsers?.[0]?.isActive === true,
          accountIsActive: u.isActive,
          tenantUsers: undefined,
          branchId: branchMembership?.branchId || null,
          branchName: branchMembership?.branch?.name || null,
          cashboxId: cashboxAssignments.get(u.id) || null,
          assignedRoles: roles.map(r => r.roleName || r.roleId),
          overridesCount: overrides.length
        };
      })
    );

    res.json({ success: true, data: enriched });
  } catch (error: any) {
    const status = error instanceof CashboxStoreUnavailableError ? 503 : 500;
    res.status(status).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/organization/users
 * Create user
 */
router.post("/users", requirePermission("users.create"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { username, password, role = "CASHIER", branchId, isActive = true, cashboxId } = req.body;
    const cleanCashboxId = typeof cashboxId === "string" && cashboxId.trim() ? cashboxId.trim() : null;
    const roleIds = req.body?.roleIds === undefined ? [] : req.body.roleIds;

    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    if (typeof role !== "string" || !ASSIGNABLE_TENANT_ROLES.has(role)) {
      res.status(400).json({ success: false, error: "INVALID_TENANT_ROLE" });
      return;
    }
    if (!Array.isArray(roleIds) || roleIds.some((roleId: unknown) => typeof roleId !== "string" || !roleId.trim())) {
      res.status(400).json({ success: false, error: "INVALID_ROLE_ASSIGNMENTS" });
      return;
    }
    for (const roleId of roleIds as string[]) {
      const assignedRole = await RoleService.getRoleById(roleId, tenantId);
      if (!assignedRole || assignedRole.name.toUpperCase() === "PLATFORM_OWNER" ||
        assignedRole.permissions.some((key: string) => key === "*" || key.startsWith("platform.") || key === "system.admin_reset")) {
        res.status(400).json({ success: false, error: "FORBIDDEN_ROLE_ASSIGNMENT" });
        return;
      }
    }
    if (ELEVATED_TENANT_ROLES.has(role) || roleIds.length > 0) {
      const canManageRoles = await AuthorizationService.can(
        authReq.user,
        "users.roles.manage",
        { tenantId, branchId: authReq.user?.branchId || null }
      );
      if (!canManageRoles) {
        res.status(403).json({ success: false, error: "PERMISSION_DENIED:users.roles.manage" });
        return;
      }
    }
    if (!username || typeof username !== "string" || !username.trim()) {
      res.status(400).json({ success: false, error: "اسم المستخدم مطلوب" });
      return;
    }
    if (typeof password !== "string" || password.length < 6) {
      res.status(400).json({ success: false, error: "كلمة المرور مطلوبة ويجب ألا تقل عن 6 أحرف" });
      return;
    }
    if (!branchId || typeof branchId !== "string") {
      res.status(400).json({ success: false, error: "يجب تعيين الموظف إلى فرع واحد" });
      return;
    }
    const postSessionBranchId = typeof authReq.user?.branchId === "string" && authReq.user.branchId.trim() ? authReq.user.branchId.trim() : null;
    if (!postSessionBranchId || branchId !== postSessionBranchId) {
      const canAssignTargetBranch = await AuthorizationService.canAssignUserToBranch(authReq.user, tenantId);
      if (!canAssignTargetBranch) {
        res.status(403).json({ success: false, error: "BRANCH_ACCESS_DENIED", message: "لا تملك صلاحية تعيين موظف على فرع آخر." });
        return;
      }
    }
    if (typeof isActive !== "boolean") {
      res.status(400).json({ success: false, error: "حالة التفعيل غير صالحة" });
      return;
    }
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).$transaction) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 10);
    if (cleanCashboxId) {
      await validateCashboxForBranch(tenantId, branchId, cleanCashboxId);
    }
    const createdUser = await (prisma as any).$transaction(async (tx: any) => {
      const limits = await SaasService.getTenantPlanLimits(tenantId, tx, authReq.user?.userId);
      if (!limits.allowed) throw new Error(`SUBSCRIPTION_LIMIT:${limits.reason || "الاشتراك غير صالح."}`);
      const userCount = await tx.user.count({ where: { tenantUsers: { some: { tenantId } } } });
      if (limits.maxUsers !== -1 && userCount >= limits.maxUsers) {
        throw new Error(`SUBSCRIPTION_LIMIT:وصلت المؤسسة إلى الحد الأقصى للمستخدمين في باقة ${limits.planCode} (${limits.maxUsers}). يرجى ترقية الاشتراك.`);
      }
      const branch = await tx.branch.findFirst({
        where: { id: branchId, tenantId, isActive: true },
        select: { id: true }
      });
      if (!branch) throw new Error("BRANCH_NOT_FOUND");

      const user = await tx.user.create({
        data: { username: username.trim(), passwordHash, role: role as any, isActive: true }
      });
      await tx.tenantUser.create({ data: { tenantId, userId: user.id, role, isActive } });
      await tx.branchUser.create({ data: { tenantId, branchId, userId: user.id, isDefault: true } });
      if (roleIds.length > 0) await RoleService.assignUserRoles(tenantId, user.id, roleIds, branchId, tx);
      if (cleanCashboxId) {
        await persistCashboxAuditEntry(tx, {
          tenantId,
          branchId,
          userId: authReq.user?.userId || null,
          action: "CREATE",
          entity: "UserCashboxAssignment",
          entityId: user.id,
          after: { cashboxId: cleanCashboxId },
          ipAddress: req.ip || null
        });
      }
      return user;
    }, { isolationLevel: "Serializable", maxWait: 10000, timeout: 15000 });

    PermissionService.invalidateUserCache(tenantId, createdUser.id);
    await recordRbacAuditLog({
      tenantId,
      branchId,
      userId: authReq.user?.userId || null,
      action: "CREATE",
      entity: "User",
      entityId: createdUser.id,
      after: { username: createdUser.username, role: createdUser.role, branchId, isActive, cashboxId: cleanCashboxId },
      ipAddress: req.ip || null
    });
    res.status(201).json({
      success: true,
      data: {
        id: createdUser.id,
        username: createdUser.username,
        role: createdUser.role,
        branchId,
        cashboxId: cleanCashboxId,
        isActive,
        createdAt: createdUser.createdAt
      },
      message: "تم إنشاء المستخدم وربطه بالمؤسسة والفرع المحدد بنجاح"
    });
  } catch (error: any) {
    const targetField = error?.meta?.target;
    const isDuplicateUsername = error?.code === "P2002" && (
      !targetField ||
      (Array.isArray(targetField) && targetField.includes("username")) ||
      String(targetField).includes("username")
    );
    if (isDuplicateUsername) {
      res.status(409).json({
        success: false,
        error: "اسم المستخدم مستخدم بالفعل، يرجى اختيار اسم آخر."
      });
      return;
    }
    const message = String(error?.message || "");
    if (message.startsWith("SUBSCRIPTION_LIMIT:")) {
      res.status(403).json({ success: false, error: message.slice("SUBSCRIPTION_LIMIT:".length) });
      return;
    }
    if (message === "BRANCH_NOT_FOUND") {
      res.status(404).json({ success: false, error: "الفرع المحدد غير موجود أو لا يتبع المؤسسة" });
      return;
    }
    if (error instanceof CashboxStoreUnavailableError) {
      res.status(503).json({ success: false, error: error.message });
      return;
    }
    if (error instanceof CashboxScopeError) {
      res.status(error.status).json({ success: false, error: error.message });
      return;
    }
    if (error?.code === "P2028" || error?.code === "P2024" ||
      /Transaction already closed|expired transaction|timed?\s*out/i.test(message)) {
      console.error("[organization/users] User creation transaction timed out:", error);
      res.status(503).json({
        success: false,
        error: "استغرقت العملية وقتاً أطول من المعتاد بسبب ضغط الخادم. يرجى المحاولة مرة أخرى."
      });
      return;
    }
    console.error("[organization/users] Unexpected user creation error:", error);
    res.status(500).json({
      success: false,
      error: "تعذر إنشاء المستخدم حالياً. يرجى المحاولة مرة أخرى."
    });
  }
});

/**
 * PUT /api/organization/users/:id/profile
 * Update tenant-visible account identity fields without changing shared accounts.
 */
router.put("/users/:id/profile", requirePermission("users.update"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { id } = req.params;
    const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    if (!tenantId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!id || !username) return res.status(400).json({ success: false, error: "اسم المستخدم مطلوب" });
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).$transaction) {
      return res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
    }
    const target = await (prisma as any).user.findFirst({
      where: { id, tenantUsers: { some: { tenantId } } },
      select: { id: true, username: true, _count: { select: { tenantUsers: true } } }
    });
    if (!target) return res.status(404).json({ success: false, error: "المستخدم غير موجود ضمن المؤسسة" });
    if (target.username !== username && target._count?.tenantUsers > 1) {
      return res.status(409).json({ success: false, error: "لا يمكن تغيير اسم حساب مشترك بين مؤسسات متعددة من داخل مؤسسة واحدة" });
    }
    await (prisma as any).$transaction(async (tx: any) => {
      const membership = await tx.tenantUser.findFirst({ where: { tenantId, userId: id }, select: { role: true, isActive: true } });
      if (!membership) throw new Error("EMPLOYEE_MEMBERSHIP_NOT_FOUND");
      await assertActorCanManageTargetInTransaction(authReq.user as any, id, membership.role, tenantId, tx);
      if (target.username !== username) {
        const userModel = typeof tx.user?.updateMany === "function" ? tx.user : (prisma as any).user;
        const updated = await userModel.updateMany({ where: { id, tenantUsers: { some: { tenantId } } }, data: { username } });
        if (!updated?.count) throw new Error("EMPLOYEE_NOT_FOUND");
      }
    }, { isolationLevel: "Serializable" });
    PermissionService.invalidateUserCache(tenantId, id);
    return res.json({ success: true, data: { id, username }, message: "تم تحديث بيانات الموظف" });
  } catch (error: any) {
    if (sendGrantCeilingError(error, res)) return;
    const status = error?.code === "P2002" || error?.statusCode === 409 ? 409 :
      error?.message === "EMPLOYEE_NOT_FOUND" || error?.message === "EMPLOYEE_MEMBERSHIP_NOT_FOUND" ? 404 : 500;
    if (status === 500) console.error("[organization/users/:id/profile] Unexpected profile update error:", error);
    return res.status(status).json({ success: false,
      error: status === 409 ? "اسم المستخدم مستخدم بالفعل أو الحساب مشترك بين مؤسسات متعددة" :
        status === 404 ? "المستخدم غير موجود ضمن المؤسسة" : "تعذر تحديث بيانات الموظف حالياً. يرجى المحاولة مرة أخرى." });
  }
});

/**
 * PUT /api/organization/users/:id/manage
 * Unified tenant-scoped employee update. Each changed field is independently authorized.
 * All writes are committed together; legacy endpoints remain available for compatibility.
 */
router.put("/users/:id/manage", async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { id } = req.params;
    const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const { isActive, roleIds, branchId, cashboxId } = req.body || {};
    if (Object.prototype.hasOwnProperty.call(req.body || {}, "branchIds")) return res.status(400).json({ success: false, error: "يُسمح بإسناد فرع واحد فقط لكل موظف" });
    const overridesProvided = Object.prototype.hasOwnProperty.call(req.body || {}, "overrides");
    const overrides = req.body?.overrides;
    if (!tenantId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!id || !username || typeof isActive !== "boolean" || !Array.isArray(roleIds) ||
      roleIds.some((value: unknown) => typeof value !== "string") || !branchId || typeof branchId !== "string" ||
      (overridesProvided && (!overrides || typeof overrides !== "object" || Array.isArray(overrides)))) {
      return res.status(400).json({ success: false, error: "بيانات تعديل الموظف غير مكتملة أو غير صالحة" });
    }
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).$transaction ||
      !(prisma as any).tenantUser || !(prisma as any).branchUser || !(prisma as any).userPermissionOverride) {
      return res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
    }
    const tenantPermissions = PermissionService.getTenantPermissions();
    const tenantPermissionKeys = new Set(tenantPermissions.map(({ key }) => key));
    const desiredOverrides = new Map<string, "ALLOW" | "DENY">();
    for (const [key, effect] of Object.entries(overridesProvided ? overrides : {})) {
      if (!tenantPermissionKeys.has(key) || (effect !== "ALLOW" && effect !== "DENY")) {
        return res.status(400).json({ success: false, error: "تتضمن الاستثناءات صلاحية غير معتمدة أو خاصة بالمنصة" });
      }
      desiredOverrides.set(key, effect as "ALLOW" | "DENY");
    }
    const target = await (prisma as any).user.findFirst({
      where: { id, tenantUsers: { some: { tenantId } } },
      select: { id: true, username: true, _count: { select: { tenantUsers: true } },
        tenantUsers: { where: { tenantId }, select: { isActive: true, role: true } },
        branchUsers: { where: { tenantId }, select: { branchId: true, isDefault: true } } }
    });
    if (!target) return res.status(404).json({ success: false, error: "الموظف غير موجود ضمن المؤسسة" });
    if (target.username !== username && target._count?.tenantUsers > 1) return res.status(409).json({ success: false, error: "لا يمكن تغيير اسم حساب مشترك بين مؤسسات متعددة من داخل مؤسسة واحدة" });
    const activeBranch = (target.branchUsers || []).find((item: any) => item.isDefault) || target.branchUsers?.[0];
    const currentBranchId = activeBranch?.branchId || null;
    const currentActive = target.tenantUsers?.[0]?.isActive === true;
    const currentRoles = await RoleService.getUserRoles(tenantId, id);
    const currentRoleIds = currentRoles.map((binding) => binding.roleId).sort();
    const desiredRoleIds = [...new Set(roleIds as string[])].sort();
    const roleChanged = currentRoleIds.length !== desiredRoleIds.length || currentRoleIds.some((roleId, index) => roleId !== desiredRoleIds[index]);
    const currentOverrides = await RoleService.getUserPermissionOverrides(tenantId, id);
    const currentOverrideMap = new Map(currentOverrides.filter((item) => tenantPermissionKeys.has(item.permissionKey) &&
      (item.effect === "ALLOW" || item.effect === "DENY")).map((item) => [item.permissionKey, item.effect as "ALLOW" | "DENY"]));
    const overrideChanged = overridesProvided && (currentOverrideMap.size !== desiredOverrides.size ||
      [...currentOverrideMap].some(([key, effect]) => desiredOverrides.get(key) !== effect));
    const profileChanged = target.username !== username;
    const statusChanged = currentActive !== isActive;
    const currentBranchIds = (target.branchUsers || []).map((item: any) => item.branchId);
    const branchChanged = currentBranchId !== branchId || currentBranchIds.length !== 1;
    const userContext = authReq.user as any;
    const actorBranchId = typeof userContext?.branchId === "string" && userContext.branchId.trim() ? userContext.branchId.trim() : null;
    const isSelfTarget = userContext?.userId === id;
    if (isSelfTarget && (profileChanged || statusChanged || branchChanged || roleChanged)) {
      throw new GrantCeilingError(403, "SELF_ESCALATION_FORBIDDEN", "Self-service permission changes cannot modify profile, status, branch, or role.");
    }
    const permissionChecks: string[] = [];
    if (profileChanged) permissionChecks.push("users.update");
    if (statusChanged) permissionChecks.push(isActive ? "users.update" : "users.delete");
    if (branchChanged) permissionChecks.push("users.branch.assign");
    if (roleChanged) permissionChecks.push("users.roles.manage");
    if (overrideChanged) permissionChecks.push("users.permissions.override");
    for (const permission of permissionChecks) {
      if (isSelfTarget && permission === "users.permissions.override") continue;
      if (permission === "users.branch.assign") {
        if (!(await AuthorizationService.canAssignUserToBranch(userContext, tenantId))) {
          return res.status(403).json({ success: false, error: "BRANCH_ACCESS_DENIED", requiredPermission: permission, message: "لا تملك صلاحية نقل أو إدارة موظف ضمن فرع آخر." });
        }
        continue;
      }
      const scopeBranchId = userContext?.branchId || null;
      if (!(await AuthorizationService.can(userContext, permission, { tenantId, branchId: scopeBranchId }))) {
        return res.status(403).json({ success: false, error: "PERMISSION_DENIED", requiredPermission: permission, message: "لا تملك الصلاحية اللازمة لتعديل أحد حقول الموظف." });
      }
    }
    const branch = await (prisma as any).branch.findFirst({ where: { id: branchId, tenantId, isActive: true }, select: { id: true } });
    if (!branch) return res.status(404).json({ success: false, error: "الفرع المحدد غير موجود أو لا يتبع المؤسسة" });
    const cleanCashboxId = typeof cashboxId === "string" && cashboxId.trim() ? cashboxId.trim() : undefined;
    if (cleanCashboxId) await validateCashboxForBranch(tenantId, branchId, cleanCashboxId);
    const selectedRoles = roleChanged ? await Promise.all(desiredRoleIds.map((roleId) => RoleService.getRoleById(roleId, tenantId))) : [];
    if (roleChanged) {
      const unsafeRole = selectedRoles.some((role) => !role || String(role.name || "").toUpperCase() === "PLATFORM_OWNER" ||
        (role.permissions || []).some((key: string) => key === "*" || key.startsWith("platform.") || key === "system.admin_reset"));
      if (unsafeRole) return res.status(400).json({ success: false, error: "لا يمكن إسناد دور يحتوي على صلاحيات المنصة أو صلاحيات الطوارئ إلى موظف مؤسسة" });
      if (selectedRoles.filter((role) => role?.isSystemRole).length !== 1) return res.status(400).json({ success: false, error: "يجب اختيار دور نظامي أساسي واحد فقط مع أي أدوار إضافية" });
    }
    const auditWrittenInTransaction = await (prisma as any).$transaction(async (tx: any) => {
      const currentMembership = await tx.tenantUser.findFirst({ where: { tenantId, userId: id }, select: { role: true, isActive: true } });
      if (!currentMembership || currentMembership.isActive !== true) throw new Error("EMPLOYEE_MEMBERSHIP_NOT_FOUND");
      if (!isSelfTarget) await assertActorCanManageTargetInTransaction(userContext, id, currentMembership.role, tenantId, tx);
      else if (overrideChanged) {
        const liveRoleIds = (await RoleService.getUserRoles(tenantId, id, tx)).map((binding) => binding.roleId).sort();
        if (liveRoleIds.length !== desiredRoleIds.length || liveRoleIds.some((roleId, index) => roleId !== desiredRoleIds[index])) {
          throw new GrantCeilingError(403, "SELF_ESCALATION_FORBIDDEN", "Self role changes are always forbidden.");
        }
        const liveBranch = await tx.branchUser.findFirst({
          where: { tenantId, userId: id, branch: { tenantId, isActive: true } },
          orderBy: { isDefault: "desc" }, select: { branchId: true }
        });
        if ((liveBranch?.branchId || null) !== branchId) {
          throw new GrantCeilingError(403, "SELF_ESCALATION_FORBIDDEN", "Self branch changes are always forbidden.");
        }
        await GrantCeilingService.assertActorCanManageSelfOperationalPermissions(userContext, tenantId, [], tx);
        const selfBeforePermissions = await targetEffectivePermissions(tenantId, id, liveBranch?.branchId || null, tx);
        const requestedSelfKeys: string[] = [];
        for (const [permissionKey, effect] of desiredOverrides) {
          const desiredAllowed = effect === "ALLOW";
          if (!GrantCeilingService.isOwnerSelfOperationalPermissionAllowed(permissionKey)) {
            if (desiredAllowed !== selfBeforePermissions.has(permissionKey)) {
              if (["users.permissions.override", "users.roles.manage"].includes(permissionKey) && !desiredAllowed) {
                const simulatedAfter = new Set(selfBeforePermissions);
                simulatedAfter.delete(permissionKey);
                await GrantCeilingService.assertLastActiveOwnerRecoveryPermissions(tenantId, id, simulatedAfter, tx);
              }
              throw new GrantCeilingError(403, "SELF_PERMISSION_KEY_FORBIDDEN", "Sensitive and administrative permissions cannot be changed through self-service.", [permissionKey]);
            }
            continue;
          }
          if (desiredAllowed !== selfBeforePermissions.has(permissionKey)) requestedSelfKeys.push(permissionKey);
        }
        await GrantCeilingService.assertActorCanManageSelfOperationalPermissions(userContext, tenantId, requestedSelfKeys, tx);
        for (const permissionKey of requestedSelfKeys) {
          const effect = desiredOverrides.get(permissionKey)!;
          const permission = await tx.permission.upsert({
            where: { key: permissionKey },
            create: { key: permissionKey, module: permissionKey.split(".")[0] || "general", action: permissionKey.split(".")[2] || "custom" },
            update: {}
          });
          await tx.userPermissionOverride.upsert({
            where: { userId_permissionId_tenantId: { userId: id, permissionId: permission.id, tenantId } },
            create: { tenantId, userId: id, permissionId: permission.id, effect },
            update: { effect }
          });
        }
        if (requestedSelfKeys.length > 0) {
          const selfAfterPermissions = await targetEffectivePermissions(tenantId, id, liveBranch?.branchId || null, tx);
          await GrantCeilingService.assertLastActiveOwnerRecoveryPermissions(tenantId, id, selfAfterPermissions, tx);
          await recordRbacAuditLog({
            tenantId, branchId: liveBranch?.branchId || null, userId: userContext.userId, action: "UPDATE",
            entity: "UserPermissionOverride", entityId: id,
            before: { effectivePermissions: [...selfBeforePermissions] },
            after: { effectivePermissions: [...selfAfterPermissions], changedKeys: requestedSelfKeys },
            ipAddress: req.ip || null
          }, tx);
        }
        return true;
      }
      const branchAssignment = typeof tx.branchUser?.findFirst === "function"
        ? await tx.branchUser.findFirst({
            where: { tenantId, userId: id, branch: { tenantId, isActive: true } },
            orderBy: { isDefault: "desc" }, select: { branchId: true }
          })
        : null;
      const targetBranchId = branchAssignment?.branchId || currentBranchId || null;
      const beforePermissions = !isSelfTarget && (roleChanged || overrideChanged) ? await targetEffectivePermissions(tenantId, id, targetBranchId, tx) : null;
      const currentRole = String(currentMembership.role || "").toUpperCase();
      const desiredOwner = roleChanged && selectedRoles.some((role: any) => String(role?.name || "").toUpperCase() === "OWNER");
      if (roleChanged) {
        const desiredPrimaryRole = selectedRoles.find((role: any) => role?.isSystemRole);
        if (desiredPrimaryRole) await assertActorCanManageTargetInTransaction(userContext, id, desiredPrimaryRole.name, tenantId, tx);
      }
      if (currentRole === "OWNER" && ((statusChanged && !isActive) || (roleChanged && !desiredOwner)) &&
        await isLastActiveTenantOwner(tenantId, id, tx)) throw new Error("LAST_ACTIVE_OWNER_PROTECTED");
      const currentElevated = currentMembership.isActive === true && ELEVATED_TENANT_ROLES.has(currentRole);
      const desiredElevated = roleChanged && selectedRoles.some((role: any) => ELEVATED_TENANT_ROLES.has(String(role?.name || "").toUpperCase()));
      if (currentElevated && ((statusChanged && !isActive) || (roleChanged && !desiredElevated)) &&
        await isLastActiveTenantAdmin(tenantId, id, tx)) throw new Error("LAST_ACTIVE_ADMIN_PROTECTED");
      if (profileChanged) {
        const updated = await tx.user.updateMany({ where: { id, tenantUsers: { some: { tenantId } } }, data: { username } });
        if (!updated?.count) throw new Error("EMPLOYEE_NOT_FOUND");
      }
      const validBranch = await tx.branch.findFirst({ where: { id: branchId, tenantId, isActive: true }, select: { id: true } });
      if (!validBranch) throw new Error("INVALID_BRANCH_SCOPE");
      if (branchChanged) {
        await tx.branchUser.deleteMany({ where: { tenantId, userId: id } });
        await tx.branchUser.create({ data: { tenantId, branchId, userId: id, isDefault: true } });
      }
      if (roleChanged || branchChanged) await RoleService.assignUserRoles(tenantId, id, desiredRoleIds, branchId, tx);
      if (overrideChanged && !isSelfTarget) {
        const validKeys = [...tenantPermissionKeys];
        if (validKeys.length) await tx.userPermissionOverride.deleteMany({ where: { tenantId, userId: id, permission: { key: { in: validKeys } } } });
        for (const [permissionKey, effect] of desiredOverrides) {
          const permission = await tx.permission.upsert({
            where: { key: permissionKey },
            create: { key: permissionKey, module: permissionKey.split(".")[0] || "general", action: permissionKey.split(".")[2] || "custom" },
            update: {}
          });
          await tx.userPermissionOverride.create({ data: { tenantId, userId: id, permissionId: permission.id, effect } });
        }
      }
      if (beforePermissions) {
        const afterBranchId = branchChanged ? branchId : targetBranchId;
        const afterPermissions = await targetEffectivePermissions(tenantId, id, afterBranchId, tx);
        await GrantCeilingService.assertNoPrivilegeGainAboveActor(userContext, id, tenantId, beforePermissions, afterPermissions, actorBranchId, tx);
      }
      if (statusChanged) {
        const updated = await tx.tenantUser.updateMany({ where: { userId: id, tenantId }, data: { isActive } });
        if (!updated?.count) throw new Error("EMPLOYEE_MEMBERSHIP_NOT_FOUND");
      }
      if (cleanCashboxId) await persistCashboxAuditEntry(tx, {
        tenantId, branchId, userId: authReq.user?.userId || null, action: "UPDATE",
        entity: "UserCashboxAssignment", entityId: id, after: { cashboxId: cleanCashboxId }, ipAddress: req.ip || null
      });
      return false;
    }, { isolationLevel: "Serializable" });
    PermissionService.invalidateUserCache(tenantId, id);
    if (!isSelfTarget && !auditWrittenInTransaction) await recordRbacAuditLog({
      tenantId, branchId, userId: authReq.user?.userId || null, action: "UPDATE", entity: "User", entityId: id,
      after: { username, isActive, branchId, roleIds: desiredRoleIds, overridesCount: desiredOverrides.size, ...(cleanCashboxId ? { cashboxId: cleanCashboxId } : {}) },
      ipAddress: req.ip || null
    });
    return res.json({
      success: true, message: "تم حفظ بيانات الموظف وحالته ودوره وفرعه واستثناءاته في عملية واحدة.",
      data: { id, username, isActive, branchId, ...(cleanCashboxId ? { cashboxId: cleanCashboxId } : {}), roleIds: desiredRoleIds, overrides: Object.fromEntries(desiredOverrides) }
    });
  } catch (error: any) {
    if (sendGrantCeilingError(error, res)) return;
    const status = error instanceof CashboxStoreUnavailableError ? 503 : error instanceof CashboxScopeError ? error.status :
      error?.message === "EMPLOYEE_NOT_FOUND" || error?.message === "EMPLOYEE_MEMBERSHIP_NOT_FOUND" ? 404 :
      error?.message === "LAST_ACTIVE_OWNER_PROTECTED" || error?.message === "LAST_ACTIVE_ADMIN_PROTECTED" ? 409 :
      error?.message === "INVALID_BRANCH_SCOPE" ? 404 : 500;
    return res.status(status).json({ success: false, code: error?.message, error: error.message });
  }
});
/**
 * POST /api/organization/users/:id/deactivate
 * Safely deactivate only this tenant membership; never delete the global account.
 */
router.post("/users/:id/deactivate", requirePermission("users.delete"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { id } = req.params;
    if (!tenantId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!id) return res.status(400).json({ success: false, error: "معرف المستخدم مطلوب" });
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).$transaction) return res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
    const result = await (prisma as any).$transaction(async (tx: any) => {
      const membership = await tx.tenantUser.findFirst({ where: { tenantId, userId: id }, select: { role: true, isActive: true } });
      if (!membership) throw new Error("EMPLOYEE_MEMBERSHIP_NOT_FOUND");
      await assertActorCanManageTargetInTransaction(authReq.user as any, id, membership.role, tenantId, tx);
      if (await isLastActiveTenantOwner(tenantId, id, tx)) throw new Error("LAST_ACTIVE_OWNER_PROTECTED");
      if (await isLastActiveTenantAdmin(tenantId, id, tx)) throw new Error("LAST_ACTIVE_ADMIN_PROTECTED");
      return tx.tenantUser.updateMany({ where: { userId: id, tenantId }, data: { isActive: false } });
    }, { isolationLevel: "Serializable" });
    if (!result?.count) return res.status(404).json({ success: false, error: "المستخدم غير موجود ضمن المؤسسة" });
    PermissionService.invalidateUserCache(tenantId, id);
    await recordRbacAuditLog({ tenantId, branchId: authReq.user?.branchId || null, userId: authReq.user?.userId || null,
      action: "UPDATE", entity: "User", entityId: id, after: { isActive: false, action: "DEACTIVATE" }, ipAddress: req.ip || null });
    return res.json({ success: true, data: { id, isActive: false }, message: "تم تعطيل عضوية الموظف في هذه المؤسسة فقط" });
  } catch (error: any) {
    if (sendGrantCeilingError(error, res)) return;
    const status = error?.message === "EMPLOYEE_MEMBERSHIP_NOT_FOUND" ? 404 :
      error?.message === "LAST_ACTIVE_OWNER_PROTECTED" || error?.message === "LAST_ACTIVE_ADMIN_PROTECTED" ? 409 : 500;
    return res.status(status).json({ success: false, code: error?.message, error: error.message });
  }
});
/**
 * PUT /api/organization/users/:id/branch
 * Change the single branch assigned to a tenant user.
 */
router.put("/users/:id/branch", requirePermission("users.branch.assign"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { id } = req.params;
    const { branchId } = req.body;
    if (!tenantId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!id || !branchId || typeof branchId !== "string") return res.status(400).json({ success: false, error: "معرف المستخدم والفرع مطلوبان" });
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).$transaction) return res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
    const user = await (prisma as any).user.findFirst({
      where: { id, tenantUsers: { some: { tenantId } } }, select: { id: true }
    });
    if (!user) return res.status(404).json({ success: false, error: "المستخدم غير موجود" });
    await (prisma as any).$transaction(async (tx: any) => {
      const currentRoles = await RoleService.getUserRoles(tenantId, id, tx);
      const membership = typeof tx.tenantUser?.findFirst === "function"
        ? await tx.tenantUser.findFirst({ where: { tenantId, userId: id }, select: { role: true, isActive: true } })
        : { role: currentRoles[0]?.roleName, isActive: true };
      if (!membership?.role) throw new Error("EMPLOYEE_MEMBERSHIP_NOT_FOUND");
      await assertActorCanManageTargetInTransaction(authReq.user as any, id, membership.role, tenantId, tx);
      const branch = await tx.branch.findFirst({ where: { id: branchId, tenantId, isActive: true }, select: { id: true } });
      if (!branch) throw new Error("INVALID_BRANCH_SCOPE");
      await tx.branchUser.deleteMany({ where: { tenantId, userId: id } });
      await tx.branchUser.create({ data: { tenantId, branchId, userId: id, isDefault: true } });
      if (currentRoles.length > 0) await RoleService.assignUserRoles(tenantId, id, currentRoles.map((binding) => binding.roleId), branchId, tx);
    }, { isolationLevel: "Serializable" });
    PermissionService.invalidateUserCache(tenantId, id);
    return res.json({ success: true, data: { userId: id, branchId }, message: "تم تحديث فرع الموظف بنجاح" });
  } catch (error: any) {
    if (sendGrantCeilingError(error, res)) return;
    const status = error?.message === "EMPLOYEE_MEMBERSHIP_NOT_FOUND" || error?.message === "INVALID_BRANCH_SCOPE" ? 404 : 500;
    return res.status(status).json({ success: false, code: error?.message, error: error.message });
  }
});
/**
 * PUT /api/organization/users/:id/status
 * Toggle user active/deactivated
 */
router.put("/users/:id/status", async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { id } = req.params;
    const { isActive } = req.body;
    if (!tenantId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!id) return res.status(400).json({ success: false, error: "معرف المستخدم مطلوب" });
    if (typeof isActive !== "boolean") return res.status(400).json({ success: false, error: "حالة التفعيل غير صالحة" });
    if (isActive && authReq.user?.userId === id) {
      return res.status(403).json({ success: false, code: "SELF_ESCALATION_FORBIDDEN", error: "لا يمكن إعادة تفعيل عضوية الحساب ذاتياً." });
    }
    const requiredPermission = isActive ? "users.update" : "users.delete";
    const actorBranchId = typeof authReq.user?.branchId === "string" ? authReq.user.branchId : null;
    if (!(await AuthorizationService.can(authReq.user, requiredPermission, { tenantId, branchId: actorBranchId }))) {
      return res.status(403).json({ success: false, error: "PERMISSION_DENIED", requiredPermission });
    }
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).$transaction) return res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
    const updateResult = await (prisma as any).$transaction(async (tx: any) => {
      const membership = await tx.tenantUser.findFirst({ where: { tenantId, userId: id }, select: { role: true, isActive: true } });
      if (!membership) throw new Error("EMPLOYEE_MEMBERSHIP_NOT_FOUND");
      await assertActorCanManageTargetInTransaction(authReq.user as any, id, membership.role, tenantId, tx);
      if (!isActive) {
        if (await isLastActiveTenantOwner(tenantId, id, tx)) throw new Error("LAST_ACTIVE_OWNER_PROTECTED");
        if (await isLastActiveTenantAdmin(tenantId, id, tx)) throw new Error("LAST_ACTIVE_ADMIN_PROTECTED");
      }
      const updated = await tx.tenantUser.updateMany({ where: { userId: id, tenantId }, data: { isActive } });
      if (updated?.count) {
        await recordRbacAuditLog({
          tenantId,
          branchId: authReq.user?.branchId || null,
          userId: authReq.user?.userId || null,
          action: "UPDATE",
          entity: "TenantUser",
          entityId: id,
          before: { isActive: membership.isActive },
          after: { isActive, action: isActive ? "REACTIVATE" : "DEACTIVATE" },
          ipAddress: req.ip || null
        }, tx);
      }
      return updated;
    }, { isolationLevel: "Serializable" });
    if (!updateResult || updateResult.count === 0) return res.status(404).json({ success: false, error: "المستخدم غير موجود ضمن المؤسسة" });
    PermissionService.invalidateUserCache(tenantId, id);
    return res.json({ success: true, message: isActive ? "تم تفعيل عضوية المستخدم في المؤسسة بنجاح" : "تم تعطيل عضوية المستخدم في المؤسسة", data: { id, isActive } });
  } catch (error: any) {
    if (sendGrantCeilingError(error, res)) return;
    const status = error?.message === "EMPLOYEE_MEMBERSHIP_NOT_FOUND" ? 404 :
      error?.message === "LAST_ACTIVE_OWNER_PROTECTED" || error?.message === "LAST_ACTIVE_ADMIN_PROTECTED" ? 409 : 500;
    return res.status(status).json({ success: false, code: error?.message, error: error.message });
  }
});
/**
 * POST /api/organization/users/:id/roles
 * Assign roles to user
 */
router.post("/users/:id/roles", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { id } = req.params;
    const { roleIds, branchId } = req.body;
    if (!tenantId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!id || !Array.isArray(roleIds) || roleIds.some((roleId: unknown) => typeof roleId !== "string")) return res.status(400).json({ success: false, error: "قائمة الأدوار غير صالحة" });
    if (!branchId || typeof branchId !== "string") return res.status(400).json({ success: false, error: "يجب ربط أدوار الموظف بفرع واحد" });
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).$transaction) return res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
    await (prisma as any).$transaction(async (tx: any) => {
      const [membership, branch] = await Promise.all([
        tx.tenantUser.findFirst({ where: { tenantId, userId: id }, select: { role: true, isActive: true } }),
        tx.branch.findFirst({ where: { id: branchId, tenantId, isActive: true }, select: { id: true } })
      ]);
      if (!membership || membership.isActive !== true) throw new Error("EMPLOYEE_MEMBERSHIP_NOT_FOUND");
      if (!branch) throw new Error("INVALID_BRANCH_SCOPE");
      await assertActorCanManageTargetInTransaction(authReq.user as any, id, membership.role, tenantId, tx);
      if (authReq.user?.userId === id) {
        await GrantCeilingService.assertActorCanManageTarget(authReq.user as any, id, membership.role, tenantId, tx);
      }
      const targetBranchAssignment = typeof tx.branchUser?.findFirst === "function"
        ? await tx.branchUser.findFirst({
            where: { tenantId, userId: id, branch: { tenantId, isActive: true } },
            orderBy: { isDefault: "desc" }, select: { branchId: true }
          })
        : { branchId };
      const targetBranchId = targetBranchAssignment?.branchId || branchId;
      if (targetBranchId !== branchId) throw new Error("INVALID_BRANCH_SCOPE");
      const beforePermissions = await targetEffectivePermissions(tenantId, id, targetBranchId, tx);
      const selectedRoles = await Promise.all(roleIds.map((roleId: string) => RoleService.getRoleById(roleId, tenantId, tx)));
      if (selectedRoles.some((role: any) => !role)) throw new Error("ROLE_NOT_FOUND");
      const unsafeRole = selectedRoles.some((role: any) => String(role.name || "").toUpperCase() === "PLATFORM_OWNER" ||
        (role.permissions || []).some((key: string) => key === "*" || key.startsWith("platform.") || key === "system.admin_reset"));
      if (unsafeRole) throw new Error("TENANT_ROLE_NOT_ASSIGNABLE");
      const desiredPrimaryRole = selectedRoles.find((role: any) => role?.isSystemRole);
      if (desiredPrimaryRole) await assertActorCanManageTargetInTransaction(authReq.user as any, id, desiredPrimaryRole.name, tenantId, tx);
      const currentRole = String(membership.role || "").toUpperCase();
      const remainsOwner = selectedRoles.some((role: any) => String(role?.name || "").toUpperCase() === "OWNER");
      if (currentRole === "OWNER" && !remainsOwner && await isLastActiveTenantOwner(tenantId, id, tx)) throw new Error("LAST_ACTIVE_OWNER_PROTECTED");
      const wasElevated = membership.isActive === true && ELEVATED_TENANT_ROLES.has(currentRole);
      const remainsElevated = selectedRoles.some((role: any) => ELEVATED_TENANT_ROLES.has(String(role?.name || "").toUpperCase()));
      if (wasElevated && !remainsElevated && await isLastActiveTenantAdmin(tenantId, id, tx)) throw new Error("LAST_ACTIVE_ADMIN_PROTECTED");
      await RoleService.assignUserRoles(tenantId, id, roleIds, branchId, tx);
      const afterPermissions = await targetEffectivePermissions(tenantId, id, targetBranchId, tx);
      await GrantCeilingService.assertNoPrivilegeGainAboveActor(authReq.user as any, id, tenantId,
        beforePermissions, afterPermissions, authReq.user?.branchId || null, tx);
    }, { isolationLevel: "Serializable" });
    PermissionService.invalidateUserCache(tenantId, id);
    return res.json({ success: true, message: "تم تحديث أدوار المستخدم ضمن الفرع المحدد بنجاح" });
  } catch (error: any) {
    if (sendGrantCeilingError(error, res)) return;
    const status = error?.message === "EMPLOYEE_MEMBERSHIP_NOT_FOUND" || error?.message === "ROLE_NOT_FOUND" ||
      error?.message === "INVALID_BRANCH_SCOPE" ? 404 :
      error?.message === "LAST_ACTIVE_OWNER_PROTECTED" || error?.message === "LAST_ACTIVE_ADMIN_PROTECTED" ? 409 :
      error?.message === "TENANT_ROLE_NOT_ASSIGNABLE" ? 400 : 500;
    return res.status(status).json({ success: false, code: error?.message, error: error.message });
  }
});
/**
 * PUT /api/organization/users/:id/password
 * Reset a tenant employee's password (requires users.update) or change own password (requires currentPassword).
 */
router.put("/users/:id/password", async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest, tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const actorUserId = authReq.user?.userId, { id } = req.params, { newPassword, currentPassword } = req.body || {};
    if (!tenantId || !actorUserId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!id || typeof newPassword !== "string" || newPassword.length < 6) return res.status(400).json({ success: false, error: "كلمة المرور الجديدة مطلوبة ويجب ألا تقل عن 6 أحرف" });
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).$transaction) return res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
    const isSelf = actorUserId === id;
    if (!isSelf) {
      const canUpdate = await AuthorizationService.can(authReq.user as any, "users.update", { tenantId, branchId: authReq.user?.branchId || null });
      if (!canUpdate) return res.status(403).json({ success: false, error: "PERMISSION_DENIED", requiredPermission: "users.update" });
    } else if (typeof currentPassword !== "string" || !currentPassword) return res.status(400).json({ success: false, error: "كلمة المرور الحالية مطلوبة لتغيير كلمة مرورك" });
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await (prisma as any).$transaction(async (tx: any) => {
      const target = await tx.user.findFirst({ where: { id, tenantUsers: { some: { tenantId } } },
        select: { id: true, username: true, role: true, passwordHash: true, _count: { select: { tenantUsers: true } },
          tenantUsers: { where: { tenantId }, select: { role: true, isActive: true } } } });
      const membership = target?.tenantUsers?.[0];
      if (!target || !membership || membership.isActive !== true) throw new Error("TARGET_USER_NOT_FOUND");
      let platformOwner = false, policyActor = authReq.user as any;
      if (!isSelf) {
        const globalTargetRole = String(target.role || "").trim().toUpperCase();
        const targetRoles = [String(membership.role || "").trim().toUpperCase(), globalTargetRole].filter(Boolean);
        const elevated = targetRoles.some(role => ["OWNER", "TENANT_ADMIN", "ADMIN", "SUPER_ADMIN", "PLATFORM_OWNER"].includes(role));
        if (elevated || (target._count?.tenantUsers || 0) > 1) {
          const actorRecord = await tx.user.findUnique({ where: { id: actorUserId }, select: { role: true, isActive: true } });
          if (!actorRecord || actorRecord.isActive !== true) throw new GrantCeilingError(403, "ACTOR_INVALID_OR_INACTIVE", "The acting account is not active.");
          platformOwner = String(actorRecord.role || "").trim().toUpperCase() === "PLATFORM_OWNER";
          if (elevated) {
            const actorMembership = await tx.tenantUser.findFirst({ where: { tenantId, userId: actorUserId }, select: { role: true, isActive: true } });
            if (!actorMembership || actorMembership.isActive !== true) throw new GrantCeilingError(403, "ACTOR_INVALID_OR_INACTIVE", "The acting tenant membership is not active.");
            const actorRole = String(actorMembership.role || "").trim().toUpperCase();
            if (targetRoles.some(role => ["OWNER", "TENANT_ADMIN"].includes(role)) && !platformOwner && actorRole !== "OWNER")
              throw new GrantCeilingError(403, "ROLE_HIERARCHY_FORBIDDEN", "Only an OWNER or PLATFORM_OWNER may manage OWNER or TENANT_ADMIN accounts.");
            if (targetRoles.some(role => ["PLATFORM_OWNER", "SUPER_ADMIN"].includes(role)) && !platformOwner)
              throw new GrantCeilingError(403, "ROLE_HIERARCHY_FORBIDDEN", "Only PLATFORM_OWNER may manage platform administrator accounts.");
            policyActor = { ...authReq.user, role: platformOwner ? "PLATFORM_OWNER" : actorRole };
          }
        }
        await GrantCeilingService.assertActorCanManageTarget(policyActor, id, membership.role, tenantId, tx);
        if (globalTargetRole && globalTargetRole !== String(membership.role || "").trim().toUpperCase())
          await GrantCeilingService.assertActorCanManageTarget(policyActor, id, globalTargetRole, tenantId, tx);
        if (globalTargetRole === "PLATFORM_OWNER" && !platformOwner) throw new GrantCeilingError(403, "PLATFORM_OWNER_PROTECTED", "Only the PLATFORM_OWNER may reset this account.");
        if ((target._count?.tenantUsers || 0) > 1 && !platformOwner) throw new Error("SHARED_USER_PROTECTED");
      } else if (!await verifyPasswordHash(currentPassword, String(target.passwordHash || ""))) throw new Error("CURRENT_PASSWORD_INVALID");
      await tx.user.update({ where: { id }, data: { passwordHash } });
      if (tx.refreshToken?.updateMany) await tx.refreshToken.updateMany({ where: { userId: id }, data: { revoked: true } });
      if (tx.session?.deleteMany) await tx.session.deleteMany({ where: { userId: id } });
      await recordRbacAuditLog({ tenantId, branchId: authReq.user?.branchId || null, userId: actorUserId, action: "UPDATE",
        entity: "User", entityId: id, after: { passwordChanged: true, byAdmin: !isSelf }, ipAddress: req.ip || null }, tx);
    }, { isolationLevel: "Serializable" });
    PermissionService.invalidateUserCache(tenantId, id);
    return res.json({ success: true, message: isSelf ? "تم تغيير كلمة المرور بنجاح" : "تمت إعادة تعيين كلمة مرور المستخدم بنجاح" });
  } catch (error: any) {
    if (sendGrantCeilingError(error, res)) return;
    if (error?.message === "TARGET_USER_NOT_FOUND") return res.status(404).json({ success: false, error: "المستخدم غير موجود ضمن المؤسسة" });
    if (error?.message === "CURRENT_PASSWORD_INVALID") return res.status(401).json({ success: false, error: "كلمة المرور الحالية غير صحيحة" });
    if (error?.message === "SHARED_USER_PROTECTED") return res.status(409).json({ success: false, error: "SHARED_USER_PROTECTED", message: "لا يمكن تغيير كلمة مرور حساب مشترك بين مؤسسات متعددة من داخل مؤسسة واحدة." });
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/organization/audit-logs
 * Read-only immutable audit trail for tenant administrators & auditors.
 */
router.get("/audit-logs", requirePermission("settings.audit.view"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    }
    if (!prisma.isConnected || !prisma.isConnected() || !(prisma as any).auditLog) {
      return res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة حالياً" });
    }

    const where: Record<string, any> = { tenantId };
    if (typeof req.query.userId === "string" && req.query.userId.trim()) {
      where.userId = req.query.userId.trim();
    }
    if (typeof req.query.branchId === "string" && req.query.branchId.trim()) {
      where.branchId = req.query.branchId.trim();
    }
    if (typeof req.query.entity === "string" && req.query.entity.trim()) {
      where.entity = req.query.entity.trim();
    }
    if (typeof req.query.action === "string" && req.query.action.trim()) {
      where.action = req.query.action.trim();
    }
    const parsedLimit = Number(req.query.limit || 100);
    const take = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 100;

    const logs = await (prisma as any).auditLog.findMany({
      where,
      orderBy: { timestamp: "desc" },
      take,
      include: {
        user: { select: { username: true } }
      }
    });

    return res.json({
      success: true,
      data: (logs || []).map((entry: any) => ({
        id: entry.id,
        timestamp: entry.timestamp,
        userId: entry.userId,
        username: entry.user?.username || "النظام",
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId,
        branchId: entry.branchId,
        ipAddress: entry.ipAddress,
        before: entry.before,
        after: entry.after
      }))
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
