// server/modules/saas/saas.router.ts
import { Router, Request, Response } from "express";
import bcrypt from "bcryptjs";
import { SaasService } from "./saas.service.js";
import { authenticateToken, AuthenticatedRequest } from "../../middleware/auth.middleware.js";

export const saasRouter = Router();

async function requireVerifiedPlatformOwner(req: Request, res: Response): Promise<boolean> {
  const user = (req as AuthenticatedRequest).user;
  if (!user || user.role !== "PLATFORM_OWNER" || !(await SaasService.isPlatformOwner(user.userId))) {
    res.status(403).json({
      success: false,
      message: "هذا الإجراء مخصص لمالك المنصة السحابية الموثّق فقط.",
    });
    return false;
  }
  return true;
}

/**
 * Tenant creation through SaasService.registerTenantWorkflow is strictly
 * restricted to a server-verified PLATFORM_OWNER (fail-closed). Every new
 * tenant is provisioned with planCode: "TRIAL", regardless of client input.
 */
saasRouter.post("/register-tenant", authenticateToken, async (req: Request, res: Response) => {
  try {
    if (!(await requireVerifiedPlatformOwner(req, res))) return;
    const { username, password, tenantName, branchName } = req.body || {};
    if (!username || !password || !tenantName) {
      return res.status(400).json({
        success: false,
        message: "يرجى توفير اسم المستخدم وكلمة المرور واسم المؤسسة.",
      });
    }
    if (typeof username !== "string" || typeof password !== "string" || typeof tenantName !== "string") {
      return res.status(400).json({ success: false, message: "بيانات التسجيل غير صالحة." });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const result = await SaasService.registerTenantWorkflow({
      username,
      passwordHash,
      tenantName,
      branchName: typeof branchName === "string" && branchName.trim() ? branchName.trim() : "الفرع الرئيسي",
      planCode: "TRIAL",
    });

    return res.status(201).json({
      success: true,
      message: "تم إنشاء حساب المؤسسة بنجاح!",
      data: {
        tenantId: result.tenant.id,
        tenantName: result.tenant.name,
        branchId: result.branch.id,
        branchCode: result.branch.code,
        user: { id: result.user.id, username: result.user.username, role: result.user.role },
        licenseKey: result.licenseKey,
        plan: result.plan.name,
      },
    });
  } catch (err: any) {
    console.error("[SaaS Router] Registration failed:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "حدث خطأ غير متوقع أثناء تسجيل المؤسسة السحابية الجديدة.",
    });
  }
});

saasRouter.get("/metrics", authenticateToken, async (req: Request, res: Response) => {
  try {
    if (!(await requireVerifiedPlatformOwner(req, res))) return;
    const metrics = await SaasService.getPlatformOwnerMetrics();
    return res.json({ success: true, metrics });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

async function sendSubscriptionStatus(req: Request, res: Response, requestedTenantId?: string) {
  const authReq = req as AuthenticatedRequest;
  const ownTenantId = authReq.user?.tenantId;
  if (!ownTenantId) {
    return res.status(403).json({ success: false, message: "سياق المؤسسة غير متوفر." });
  }

  const targetTenantId = requestedTenantId || ownTenantId;
  if (targetTenantId !== ownTenantId && !(await requireVerifiedPlatformOwner(req, res))) {
    return;
  }

  try {
    const userId = authReq.user?.userId;
    const currentBranchId = targetTenantId === ownTenantId ? authReq.user?.branchId || undefined : undefined;
    if (targetTenantId === ownTenantId && await SaasService.isPlatformOwner(userId)) {
      const ownerTenantStatus = currentBranchId
        ? await SaasService.getSubscriptionStatus(targetTenantId, currentBranchId)
        : await SaasService.getSubscriptionStatus(targetTenantId);
      return res.json({
        success: true,
        data: {
          ...ownerTenantStatus,
          subscriptionStatus: "ACTIVE",
          plan: "ENTERPRISE",
          planName: "Enterprise",
          transactionLimit: -1,
          warningThreshold: 0,
          maxBranches: -1,
          maxUsers: -1,
          startsAt: null,
          expiresAt: null,
          isTrial: false,
          isBlocked: false,
          isWarning: false,
          allowed: true,
          isPlatformOwnerExempt: true,
          blockReason: null
        }
      });
    }
    const data = currentBranchId
      ? await SaasService.getSubscriptionStatus(targetTenantId, currentBranchId)
      : await SaasService.getSubscriptionStatus(targetTenantId);
    return res.json({ success: true, data });
  } catch (err: any) {
    const status = err.message === "TENANT_NOT_FOUND" ? 404 : 503;
    return res.status(status).json({
      success: false,
      message: status === 404 ? "المؤسسة المطلوبة غير موجودة." : "تعذر التحقق من الاشتراك من الخادم.",
    });
  }
}

saasRouter.get("/subscription-status", authenticateToken, async (req: Request, res: Response) => {
  return sendSubscriptionStatus(req, res);
});

saasRouter.get("/subscription-status/:tenantId", authenticateToken, async (req: Request, res: Response) => {
  return sendSubscriptionStatus(req, res, req.params.tenantId);
});

saasRouter.post("/seed-plans", authenticateToken, async (req: Request, res: Response) => {
  try {
    if (!(await requireVerifiedPlatformOwner(req, res))) return;
    await SaasService.seedSubscriptionPlans();
    return res.json({
      success: true,
      message: "تم توحيد حدود العمليات والمدة التجريبية مع الحفاظ على الأسعار والبيانات التجارية الأخرى.",
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

saasRouter.post("/subscription-status/toggle", authenticateToken, async (req: Request, res: Response) => {
  try {
    if (!(await requireVerifiedPlatformOwner(req, res))) return;
    const { tenantId, isActive } = req.body || {};
    if (typeof tenantId !== "string" || !tenantId.trim() || typeof isActive !== "boolean") {
      return res.status(400).json({ success: false, message: "بيانات تغيير حالة الاشتراك غير صالحة." });
    }
    const data = await SaasService.setTenantSubscriptionActive({ tenantId: tenantId.trim(), isActive });
    return res.json({
      success: true,
      message: isActive ? "تمت إعادة تفعيل الاشتراك والترخيص." : "تم إيقاف الاشتراك والترخيص.",
      data,
    });
  } catch (err: any) {
    const status = err.message === "TENANT_NOT_FOUND" || err.message === "SUBSCRIPTION_NOT_FOUND" ? 404
      : err.message === "SUBSCRIPTION_EXPIRED" ? 409
      : 503;
    return res.status(status).json({ success: false, message: err.message });
  }
});

saasRouter.get("/tenants/:tenantId/subscription-history", authenticateToken, async (req: Request, res: Response) => {
  try {
    if (!(await requireVerifiedPlatformOwner(req, res))) return;
    const tenantId = typeof req.params.tenantId === "string" ? req.params.tenantId.trim() : "";
    if (!tenantId) {
      return res.status(400).json({ success: false, message: "معرّف المؤسسة مطلوب." });
    }
    const history = await SaasService.getTenantSubscriptionHistory(tenantId);
    return res.json({ success: true, data: history });
  } catch (err: any) {
    const status = err.message === "TENANT_NOT_FOUND" ? 404 : 503;
    return res.status(status).json({ success: false, message: err.message });
  }
});

saasRouter.post("/activate-subscription", authenticateToken, async (req: Request, res: Response) => {
  try {
    if (!(await requireVerifiedPlatformOwner(req, res))) return;
    const { tenantId, planCode, durationMonths } = req.body || {};
    if (
      typeof tenantId !== "string" || !tenantId.trim() ||
      typeof planCode !== "string" ||
      !Number.isInteger(durationMonths)
    ) {
      return res.status(400).json({ success: false, message: "بيانات تفعيل الاشتراك غير صالحة." });
    }
    const activation = await SaasService.activateSubscription({
      tenantId: tenantId.trim(),
      planCode,
      durationMonths,
    });
    return res.json({
      success: true,
      message: "تم تفعيل الاشتراك وتحديث الترخيص السحابي بنجاح.",
      data: activation,
    });
  } catch (err: any) {
    const status = err.message === "TENANT_NOT_FOUND" ? 404
      : err.message === "INVALID_SUBSCRIPTION_DURATION" || err.message.startsWith("UNKNOWN_SUBSCRIPTION_PLAN:") ? 400
      : 503;
    return res.status(status).json({ success: false, message: err.message });
  }
});
