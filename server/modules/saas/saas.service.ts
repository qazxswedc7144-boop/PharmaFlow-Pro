// server/modules/saas/saas.service.ts
import { randomUUID } from "node:crypto";
import { prisma } from "../../database/prisma.js";
import { SAAS_PLAN_CATALOG, SAAS_WARNING_THRESHOLD, getSubscriptionPlanDefinition } from "../../../src/shared/saas/planCatalog.js";

type PrismaLike = any;

// Prisma requires a concrete endDate. TRIAL is usage-bound, so this sentinel
// is intentionally beyond any practical subscription lifetime and is never
// used as a time-based entitlement gate for TRIAL.
const TRIAL_END_DATE = new Date("9999-12-31T23:59:59.999Z");

export class SaasService {
  /**
   * Keep only canonical entitlement columns synchronized. Prices and other
   * commercial metadata on existing rows are deliberately preserved.
   */
  static async seedSubscriptionPlans(client: PrismaLike = prisma): Promise<void> {
    for (const plan of Object.values(SAAS_PLAN_CATALOG)) {
      await client.subscriptionPlan.upsert({
        where: { code: plan.code },
        update: {
          transactionLimit: plan.transactionLimit,
          ...(plan.code === "TRIAL" ? { durationDays: 30 } : {}),
        },
        create: {
          code: plan.code,
          name: plan.name,
          price: plan.price,
          durationDays: plan.durationDays,
          transactionLimit: plan.transactionLimit,
        },
      });
    }
  }

  /**
   * Public registration always provisions TRIAL. The complete tenant graph is
   * created atomically; partial tenant/user/branch/license records cannot remain.
   */
  static async registerTenantWorkflow(
    data: {
      username: string;
      passwordHash: string;
      tenantName: string;
      branchName: string;
      planCode: string;
    },
    internalOptions: { tenantMembershipRole?: "OWNER" | "TENANT_ADMIN" } = {},
  ) {
    // This server-only option changes the new tenant membership role only.
    // The global User.role remains TENANT_ADMIN; platform roles are never accepted here.
    const tenantMembershipRole = internalOptions.tenantMembershipRole === "OWNER" ? "OWNER" : "TENANT_ADMIN";
    return prisma.$transaction(async (tx: PrismaLike) => {
      await this.seedSubscriptionPlans(tx);
      const plan = await tx.subscriptionPlan.findUnique({ where: { code: "TRIAL" } });
      if (!plan) throw new Error("TRIAL_PLAN_UNAVAILABLE");

      const tenant = await tx.tenant.create({
        data: { name: data.tenantName, isActive: true },
      });
      const user = await tx.user.create({
        data: {
          username: data.username,
          passwordHash: data.passwordHash,
          role: "TENANT_ADMIN",
          isActive: true,
        },
      });
      await tx.tenantUser.create({
        data: { tenantId: tenant.id, userId: user.id, role: tenantMembershipRole },
      });

      const branchCode = `BRH-${tenant.id.slice(0, 4).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;
      const branch = await tx.branch.create({
        data: {
          code: branchCode,
          name: data.branchName || "الفرع الرئيسي",
          isActive: true,
          tenantId: tenant.id,
        },
      });
      await tx.branchSettings.create({ data: { branchId: branch.id } });
      await tx.branchUser.create({
        data: { tenantId: tenant.id, branchId: branch.id, userId: user.id, isDefault: true },
      });

      const startDate = new Date();
      // TRIAL is limited only by its 200 posted operations, never by elapsed days.
      const endDate = TRIAL_END_DATE;
      await tx.tenantSubscription.create({
        data: {
          tenantId: tenant.id,
          planId: plan.id,
          startDate,
          endDate,
          isActive: true,
        },
      });

      const licenseKey = `LIC-${tenant.id.slice(0, 4).toUpperCase()}-${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
      await tx.license.create({
        data: { tenantId: tenant.id, licenseKey, expiresAt: endDate, isActive: true },
      });
      await tx.usageCounter.create({ data: { tenantId: tenant.id, transactionCount: 0 } });
      await this.seedDefaultTenantAccounts(tenant.id, tx);

      return { tenant, user, branch, plan, licenseKey };
    }, { isolationLevel: "Serializable" });
  }

  private static async seedDefaultTenantAccounts(tenantId: string, client: PrismaLike): Promise<void> {
    const suffix = tenantId.slice(0, 4);
    const accounts = [
      { code: `1001-${suffix}`, name: "الحساب النقدي - الخزن", type: "ASSET" },
      { code: `1002-${suffix}`, name: "حساب البنوك", type: "ASSET" },
      { code: `1101-${suffix}`, name: "المخزون السلعي", type: "ASSET" },
      { code: `4001-${suffix}`, name: "إيرادات المبيعات", type: "REVENUE" },
      { code: `5001-${suffix}`, name: "تكلفة البضاعة المباعة", type: "EXPENSE" },
    ];
    for (const account of accounts) {
      await client.account.create({
        data: { ...account, type: account.type as any, isSystem: true, tenantId },
      });
    }
  }

  static async isPlatformOwner(userId?: string, client?: PrismaLike): Promise<boolean> {
    if (!userId) return false;
    // A supplied transaction client is authoritative; never escape to the global Prisma client.
    const userModel = client ? client.user : prisma.user;
    if (!userModel || typeof userModel.findUnique !== "function") return false;
    const user = await userModel.findUnique({
      where: { id: userId },
      select: { role: true, isActive: true },
    });
    return Boolean(user?.isActive && user.role === "PLATFORM_OWNER");
  }

  static async activateSubscription(input: {
    tenantId: string;
    planCode: string;
    durationMonths: number;
  }) {
    const planDefinition = getSubscriptionPlanDefinition(input.planCode);
    if (!Number.isInteger(input.durationMonths) || input.durationMonths < 1 || input.durationMonths > 60) {
      throw new Error("INVALID_SUBSCRIPTION_DURATION");
    }

    return prisma.$transaction(async (tx: PrismaLike) => {
      await this.seedSubscriptionPlans(tx);
      const tenant = await tx.tenant.findUnique({ where: { id: input.tenantId }, select: { id: true } });
      if (!tenant) throw new Error("TENANT_NOT_FOUND");
      const plan = await tx.subscriptionPlan.findUnique({ where: { code: planDefinition.code } });
      if (!plan) throw new Error("SUBSCRIPTION_PLAN_UNAVAILABLE");

      const startsAt = new Date();
      const activeSubscriptions = await tx.tenantSubscription.findMany({
        where: { tenantId: input.tenantId, isActive: true },
        orderBy: { endDate: "desc" },
        select: { endDate: true, plan: { select: { code: true } } },
      });
      const previousEndDate = planDefinition.code === "TRIAL"
        ? null
        : activeSubscriptions.reduce((latest: Date | null, activeSubscription: any): Date | null => {
            if (activeSubscription.plan?.code !== planDefinition.code || !activeSubscription.endDate) {
              return latest;
            }
            const candidate = new Date(activeSubscription.endDate);
            if (candidate.getTime() <= startsAt.getTime()) return latest;
            return !latest || candidate.getTime() > latest.getTime() ? candidate : latest;
          }, null);
      const renewalBaseDate = previousEndDate || startsAt;
      const expiresAt = new Date(renewalBaseDate);
      const originalDay = expiresAt.getUTCDate();
      const lastDayOfSourceMonth = new Date(Date.UTC(
        expiresAt.getUTCFullYear(),
        expiresAt.getUTCMonth() + 1,
        0,
      )).getUTCDate();
      expiresAt.setUTCDate(1);
      expiresAt.setUTCMonth(expiresAt.getUTCMonth() + input.durationMonths);
      const lastDayOfTargetMonth = new Date(Date.UTC(
        expiresAt.getUTCFullYear(),
        expiresAt.getUTCMonth() + 1,
        0,
      )).getUTCDate();
      expiresAt.setUTCDate(
        originalDay === lastDayOfSourceMonth
          ? lastDayOfTargetMonth
          : Math.min(originalDay, lastDayOfTargetMonth),
      );

      await tx.tenantSubscription.updateMany({
        where: { tenantId: input.tenantId, isActive: true },
        data: { isActive: false },
      });
      const subscription = await tx.tenantSubscription.create({
        data: {
          tenantId: input.tenantId,
          planId: plan.id,
          startDate: startsAt,
          endDate: expiresAt,
          isActive: true,
        },
      });

      const licenseKey = `LIC-${input.tenantId.slice(0, 4).toUpperCase()}-${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
      await tx.license.updateMany({
        where: { tenantId: input.tenantId, isActive: true },
        data: { isActive: false },
      });
      const existingLicense = await tx.license.findFirst({
        where: { tenantId: input.tenantId },
        orderBy: { createdAt: "desc" },
      });
      if (existingLicense) {
        await tx.license.update({
          where: { id: existingLicense.id },
          data: { licenseKey, expiresAt, isActive: true },
        });
      } else {
        await tx.license.create({
          data: { tenantId: input.tenantId, licenseKey, expiresAt, isActive: true },
        });
      }
      return { subscription, licenseKey, planCode: planDefinition.code, startsAt, expiresAt };
    }, { isolationLevel: "Serializable" });
  }

  /**
   * Suspend or reactivate the latest tenant subscription and its license atomically.
   * Reactivation is allowed only while the latest subscription is still within its paid period.
   */
  static async setTenantSubscriptionActive(input: { tenantId: string; isActive: boolean }) {
    return prisma.$transaction(async (tx: PrismaLike) => {
      const tenant = await tx.tenant.findUnique({
        where: { id: input.tenantId },
        select: { id: true },
      });
      if (!tenant) throw new Error("TENANT_NOT_FOUND");

      const latestSubscription = await tx.tenantSubscription.findFirst({
        where: { tenantId: input.tenantId },
        orderBy: { createdAt: "desc" },
        include: { plan: true },
      });
      if (!latestSubscription) throw new Error("SUBSCRIPTION_NOT_FOUND");

      if (input.isActive) {
        if (latestSubscription.plan?.code !== "TRIAL" && (!latestSubscription.endDate || new Date(latestSubscription.endDate).getTime() <= Date.now())) {
          throw new Error("SUBSCRIPTION_EXPIRED");
        }
        await tx.tenantSubscription.updateMany({
          where: { tenantId: input.tenantId, isActive: true },
          data: { isActive: false },
        });
        const isTrialSubscription = latestSubscription.plan?.code === "TRIAL";
        const effectiveEndDate = isTrialSubscription ? TRIAL_END_DATE : latestSubscription.endDate;
        const subscription = await tx.tenantSubscription.update({
          where: { id: latestSubscription.id },
          data: { isActive: true, ...(isTrialSubscription ? { endDate: TRIAL_END_DATE } : {}) },
        });
        await tx.license.updateMany({
          where: { tenantId: input.tenantId, isActive: true },
          data: { isActive: false },
        });
        const existingLicense = await tx.license.findFirst({
          where: { tenantId: input.tenantId },
          orderBy: { createdAt: "desc" },
        });
        const license = existingLicense
          ? await tx.license.update({
              where: { id: existingLicense.id },
              data: { isActive: true, expiresAt: effectiveEndDate },
            })
          : await tx.license.create({
              data: {
                tenantId: input.tenantId,
                licenseKey: `LIC-${input.tenantId.slice(0, 4).toUpperCase()}-${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`,
                expiresAt: effectiveEndDate,
                isActive: true,
              },
            });
        return { tenantId: input.tenantId, isActive: true, subscription, license };
      }

      await tx.tenantSubscription.updateMany({
        where: { tenantId: input.tenantId, isActive: true },
        data: { isActive: false },
      });
      await tx.license.updateMany({
        where: { tenantId: input.tenantId, isActive: true },
        data: { isActive: false },
      });
      return { tenantId: input.tenantId, isActive: false };
    }, { isolationLevel: "Serializable" });
  }

  static async getTenantSubscriptionHistory(tenantId: string) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) throw new Error("TENANT_NOT_FOUND");

    const history = await prisma.tenantSubscription.findMany({
      where: { tenantId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        startDate: true,
        endDate: true,
        isActive: true,
        createdAt: true,
        plan: { select: { code: true, name: true, price: true } },
      },
    });
    return history.map((item: any) => ({
      id: item.id,
      planCode: item.plan.code,
      planName: item.plan.name,
      price: Number(item.plan.price),
      startDate: item.startDate,
      endDate: item.endDate,
      isActive: item.isActive,
      createdAt: item.createdAt,
    }));
  }

  static async incrementUsage(tenantId: string, transactionClient: PrismaLike = prisma): Promise<boolean> {
    try {
      await transactionClient.usageCounter.upsert({
        where: { tenantId },
        create: { tenantId, transactionCount: 1 },
        update: { transactionCount: { increment: 1 } },
      });
      return true;
    } catch (err: any) {
      console.error("[SaaS Base] Usage increment failed; caller must abort its transaction:", err);
      return false;
    }
  }

  static async checkSubscriptionLimit(tenantId: string, userId?: string): Promise<{
    allowed: boolean;
    reason?: string;
    blockReason?: "TRIAL_LIMIT_REACHED" | "SUBSCRIPTION_EXPIRED" | "NO_ACTIVE_SUBSCRIPTION" | "UNKNOWN_SUBSCRIPTION_PLAN" | null;
    current: number;
    limit: number;
    status?: "ACTIVE" | "TRIAL" | "WARNING" | "BLOCKED" | "EXPIRED";
  }> {
    // SaaS exemption is based only on the active database user record. This
    // bypasses subscription billing gates, never tenant/branch authorization or RBAC.
    if (await this.isPlatformOwner(userId)) {
      return { allowed: true, current: 0, limit: -1, status: "ACTIVE", blockReason: null };
    }

    const activeSub = await prisma.tenantSubscription.findFirst({
      where: { tenantId, isActive: true },
      include: { plan: true },
    });
    if (!activeSub) {
      return { allowed: false, reason: "لا يوجد اشتراك نشط لهذه المؤسسة.", blockReason: "NO_ACTIVE_SUBSCRIPTION", current: 0, limit: 0, status: "EXPIRED" };
    }

    const counter = await prisma.usageCounter.findUnique({ where: { tenantId } });
    const current = counter?.transactionCount || 0;
    const planDefinition = SAAS_PLAN_CATALOG[activeSub.plan.code as keyof typeof SAAS_PLAN_CATALOG];
    if (!planDefinition) {
      return { allowed: false, reason: "خطة الاشتراك غير معروفة؛ تم إيقاف العمليات احترازياً.", blockReason: "UNKNOWN_SUBSCRIPTION_PLAN", current, limit: 0, status: "EXPIRED" };
    }
    const limit = planDefinition.transactionLimit;

    if (activeSub.plan.code !== "TRIAL" && activeSub.endDate && new Date(activeSub.endDate).getTime() <= Date.now()) {
      return {
        allowed: false,
        reason: "انتهت صلاحية الاشتراك. يرجى تجديد الخطة للمتابعة.",
        blockReason: "SUBSCRIPTION_EXPIRED",
        current,
        limit,
        status: "EXPIRED",
      };
    }
    if (limit === -1) {
      return { allowed: true, current, limit: -1, status: activeSub.plan.code === "TRIAL" ? "TRIAL" : "ACTIVE", blockReason: null };
    }
    if (current >= limit) {
      return {
        allowed: false,
        reason: `لقد تم بلوغ الحد المسموح به للحركات في الخطة (${limit} عملية). يرجى ترقية الاشتراك للمتابعة.`,
        blockReason: "TRIAL_LIMIT_REACHED",
        current,
        limit,
        status: "BLOCKED",
      };
    }
    return {
      allowed: true,
      current,
      limit,
      status: activeSub.plan.code === "TRIAL" && current >= SAAS_WARNING_THRESHOLD ? "WARNING" : activeSub.plan.code === "TRIAL" ? "TRIAL" : "ACTIVE",
      blockReason: null,
    };
  }

  static async getTenantPlanLimits(tenantId: string, client: PrismaLike = prisma, userId?: string): Promise<{
    allowed: boolean;
    planCode: string | null;
    maxBranches: number;
    maxUsers: number;
    reason?: string;
  }> {
    // SaaS exemption is verified from the database user record inside the active transaction/client.
    // This bypasses subscription plan caps only, never tenant isolation or RBAC permissions.
    if (userId && (await this.isPlatformOwner(userId, client))) {
      return {
        allowed: true,
        planCode: "ENTERPRISE",
        maxBranches: -1,
        maxUsers: -1,
      };
    }

    const subscription = await client.tenantSubscription.findFirst({
      where: { tenantId, isActive: true },
      include: { plan: true },
    });
    if (!subscription) {
      return { allowed: false, planCode: null, maxBranches: 0, maxUsers: 0, reason: "لا يوجد اشتراك نشط للمؤسسة." };
    }
    if (subscription.plan.code !== "TRIAL" && subscription.endDate && new Date(subscription.endDate).getTime() <= Date.now()) {
      return { allowed: false, planCode: subscription.plan.code, maxBranches: 0, maxUsers: 0, reason: "انتهت صلاحية الاشتراك." };
    }
    const definition = SAAS_PLAN_CATALOG[subscription.plan.code as keyof typeof SAAS_PLAN_CATALOG];
    if (!definition) {
      return { allowed: false, planCode: subscription.plan.code, maxBranches: 0, maxUsers: 0, reason: "خطة الاشتراك غير معروفة." };
    }
    return {
      allowed: true,
      planCode: definition.code,
      maxBranches: definition.maxBranches,
      maxUsers: definition.maxUsers,
    };
  }

  static async getSubscriptionStatus(tenantId: string, currentBranchId?: string) {
    const [tenant, subscription, counter, branch] = await Promise.all([
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, name: true } }),
      prisma.tenantSubscription.findFirst({
        where: { tenantId },
        orderBy: [
          { isActive: "desc" },
          { updatedAt: "desc" },
          { createdAt: "desc" },
        ],
        include: { plan: true },
      }),
      prisma.usageCounter.findUnique({ where: { tenantId } }),
      prisma.branch.findFirst({
        where: { tenantId, isActive: true, ...(currentBranchId ? { id: currentBranchId } : {}) },
        orderBy: { createdAt: "asc" },
        select: { name: true },
      }),
    ]);
    if (!tenant) throw new Error("TENANT_NOT_FOUND");

    const storedDefinition = subscription
      ? SAAS_PLAN_CATALOG[subscription.plan.code as keyof typeof SAAS_PLAN_CATALOG]
      : SAAS_PLAN_CATALOG.TRIAL;
    const definition = storedDefinition || SAAS_PLAN_CATALOG.TRIAL;

    const currentUsage = counter?.transactionCount || 0;
    const isTimeExpired = Boolean(subscription?.plan?.code !== "TRIAL" && subscription?.endDate && new Date(subscription.endDate).getTime() <= Date.now());
    const blockReason: "TRIAL_LIMIT_REACHED" | "SUBSCRIPTION_EXPIRED" | "NO_ACTIVE_SUBSCRIPTION" | "UNKNOWN_SUBSCRIPTION_PLAN" | null =
      !subscription ? "NO_ACTIVE_SUBSCRIPTION"
      : isTimeExpired ? "SUBSCRIPTION_EXPIRED"
      : !subscription.isActive ? "NO_ACTIVE_SUBSCRIPTION"
      : !storedDefinition ? "UNKNOWN_SUBSCRIPTION_PLAN"
      : definition.transactionLimit !== -1 && currentUsage >= definition.transactionLimit ? "TRIAL_LIMIT_REACHED"
      : null;
    const isBlocked = blockReason !== null;
    const status = blockReason === "SUBSCRIPTION_EXPIRED" || blockReason === "NO_ACTIVE_SUBSCRIPTION" || blockReason === "UNKNOWN_SUBSCRIPTION_PLAN" ? "EXPIRED"
      : blockReason === "TRIAL_LIMIT_REACHED" ? "BLOCKED"
      : definition.code === "TRIAL" && currentUsage >= definition.warningThreshold ? "WARNING"
      : definition.code === "TRIAL" ? "TRIAL" : "ACTIVE";

    return {
      tenantId,
      tenantName: tenant.name,
      branchName: branch?.name || null,
      plan: definition.code,
      planName: storedDefinition ? definition.name : "خطة اشتراك غير معروفة",
      subscriptionStatus: status,
      currentUsage,
      transactionLimit: definition.transactionLimit,
      warningThreshold: definition.warningThreshold,
      maxBranches: definition.maxBranches,
      maxUsers: definition.maxUsers,
      startsAt: subscription?.startDate?.toISOString?.() || null,
      expiresAt: subscription?.plan?.code === "TRIAL" ? null : subscription?.endDate?.toISOString?.() || null,
      isTrial: definition.code === "TRIAL",
      isBlocked,
      isWarning: status === "WARNING",
      allowed: !isBlocked,
      blockReason,
    };
  }

  static async getPlatformOwnerMetrics() {
    const totalTenants = await prisma.tenant.count();
    const activeSubAndTenants = await prisma.tenant.count({ where: { isActive: true } });
    const totalBranches = await prisma.branch.count();
    const activeSubscriptions = await prisma.tenantSubscription.count({ where: { isActive: true } });
    const plansWithPrice = await prisma.tenantSubscription.findMany({ include: { plan: true } });
    const totalRevenue = plansWithPrice.reduce((sum, item) => sum + Number(item.plan.price), 0);
    const totalProducts = await prisma.product.count();
    const totalInvoices = await prisma.invoice.count();
    const [tenantUsageCounters, tenants] = await Promise.all([
      prisma.usageCounter.findMany({ include: { tenant: true } }),
      prisma.tenant.findMany({
        select: {
          id: true,
          name: true,
          isActive: true,
          subscriptions: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: {
              isActive: true,
              endDate: true,
              plan: { select: { code: true, name: true, price: true } },
            },
          },
        },
        orderBy: { createdAt: "asc" },
      }),
    ]);
    const usageStats = tenantUsageCounters.map((counter: any) => ({
      tenantId: counter.tenantId,
      tenantName: counter.tenant.name,
      transactions: counter.transactionCount,
    }));
    return {
      totalTenants,
      tenants: tenants.map((tenant: any) => {
        const latestSubscription = tenant.subscriptions?.[0] || null;
        return {
          id: tenant.id,
          name: tenant.name,
          tenantIsActive: tenant.isActive,
          isActive: latestSubscription?.isActive === true,
          endDate: latestSubscription?.endDate?.toISOString?.() || null,
          planCode: latestSubscription?.plan?.code || null,
          planName: latestSubscription?.plan?.name || null,
          price: latestSubscription?.plan?.price == null ? null : Number(latestSubscription.plan.price),
        };
      }),
      activeTenants: activeSubAndTenants,
      totalBranches,
      activeSubscriptions,
      revenue: totalRevenue || 3499.00,
      globalStats: { totalProducts, totalInvoices },
      usageStats,
    };
  }
}
