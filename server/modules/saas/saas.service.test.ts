import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    subscriptionPlan: { upsert: vi.fn(), findUnique: vi.fn() },
    tenant: { create: vi.fn(), findUnique: vi.fn() },
    user: { create: vi.fn(), findUnique: vi.fn() },
    tenantUser: { create: vi.fn() },
    branch: { create: vi.fn(), findFirst: vi.fn() },
    branchSettings: { create: vi.fn() },
    branchUser: { create: vi.fn() },
    tenantSubscription: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    license: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    usageCounter: { create: vi.fn(), findUnique: vi.fn(), upsert: vi.fn() },
    account: { create: vi.fn() },
  };
  return {
    tx,
    transaction: vi.fn(),
    planUpsert: tx.subscriptionPlan.upsert,
    planFindUnique: tx.subscriptionPlan.findUnique,
    tenantCreate: tx.tenant.create,
    tenantFindUnique: tx.tenant.findUnique,
    userCreate: tx.user.create,
    userFindUnique: tx.user.findUnique,
    tenantUserCreate: tx.tenantUser.create,
    branchCreate: tx.branch.create,
    branchFindFirst: tx.branch.findFirst,
    branchSettingsCreate: tx.branchSettings.create,
    branchUserCreate: tx.branchUser.create,
    tenantSubscriptionCreate: tx.tenantSubscription.create,
    tenantSubscriptionUpdate: tx.tenantSubscription.update,
    tenantSubscriptionFindMany: tx.tenantSubscription.findMany,
    tenantSubscriptionUpdateMany: tx.tenantSubscription.updateMany,
    subscriptionFindFirst: tx.tenantSubscription.findFirst,
    licenseCreate: tx.license.create,
    licenseFindFirst: tx.license.findFirst,
    licenseUpdate: tx.license.update,
    licenseUpdateMany: tx.license.updateMany,
    usageCounterCreate: tx.usageCounter.create,
    usageCounterFindUnique: tx.usageCounter.findUnique,
    usageCounterUpsert: tx.usageCounter.upsert,
    accountCreate: tx.account.create,
  };
});

vi.mock("../../database/prisma.js", () => ({
  prisma: {
    $transaction: mocks.transaction,
    subscriptionPlan: { upsert: mocks.planUpsert, findUnique: mocks.planFindUnique },
    tenant: { create: mocks.tenantCreate, findUnique: mocks.tenantFindUnique, findMany: vi.fn(), count: vi.fn() },
    user: { create: mocks.userCreate, findUnique: mocks.userFindUnique },
    tenantUser: { create: mocks.tenantUserCreate },
    branch: { create: mocks.branchCreate, findFirst: mocks.branchFindFirst, count: vi.fn() },
    branchSettings: { create: mocks.branchSettingsCreate },
    branchUser: { create: mocks.branchUserCreate },
    tenantSubscription: {
      create: mocks.tenantSubscriptionCreate,
      update: mocks.tenantSubscriptionUpdate,
      updateMany: mocks.tenantSubscriptionUpdateMany,
      findFirst: mocks.subscriptionFindFirst,
      count: vi.fn(),
      findMany: mocks.tenantSubscriptionFindMany,
    },
    license: { create: mocks.licenseCreate, findFirst: mocks.licenseFindFirst, update: mocks.licenseUpdate, updateMany: mocks.licenseUpdateMany },
    usageCounter: { create: mocks.usageCounterCreate, findUnique: mocks.usageCounterFindUnique, upsert: mocks.usageCounterUpsert, findMany: vi.fn() },
    account: { create: mocks.accountCreate },
    product: { count: vi.fn() },
    invoice: { count: vi.fn() },
  },
}));

import { SaasService } from "./saas.service.js";
import { SAAS_PLAN_CATALOG, SAAS_WARNING_THRESHOLD } from "../../../src/shared/saas/planCatalog.js";

describe("SaaS subscription plan catalog and provisioning", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transaction.mockImplementation(async (callback: (tx: any) => Promise<any>) => callback(mocks.tx));
    mocks.planUpsert.mockResolvedValue({});
    mocks.planFindUnique.mockImplementation(async ({ where }: any) => ({
      id: `${where.code.toLowerCase()}-plan-id`,
      code: where.code,
      name: where.code === "TRIAL" ? "خطة تجريبية" : where.code,
      durationDays: SAAS_PLAN_CATALOG[where.code as keyof typeof SAAS_PLAN_CATALOG]?.durationDays || 30,
      transactionLimit: SAAS_PLAN_CATALOG[where.code as keyof typeof SAAS_PLAN_CATALOG]?.transactionLimit ?? -1,
    }));
    mocks.tenantCreate.mockResolvedValue({ id: "tenant-preview-test", name: "Preview Test Tenant" });
    mocks.tenantFindUnique.mockResolvedValue({ id: "tenant-preview-test", name: "Preview Test Tenant" });
    mocks.userCreate.mockResolvedValue({ id: "owner-preview-test", username: "preview_owner", role: "TENANT_ADMIN" });
    mocks.userFindUnique.mockResolvedValue({ role: "PLATFORM_OWNER", isActive: true });
    mocks.tenantUserCreate.mockResolvedValue({});
    mocks.branchCreate.mockResolvedValue({ id: "branch-preview-test", code: "BRH-TEST", name: "Main" });
    mocks.branchFindFirst.mockResolvedValue({ name: "Main" });
    mocks.branchSettingsCreate.mockResolvedValue({});
    mocks.branchUserCreate.mockResolvedValue({});
    mocks.tenantSubscriptionCreate.mockResolvedValue({ id: "subscription-1" });
    mocks.tenantSubscriptionUpdate.mockResolvedValue({ id: "subscription-1", isActive: true });
    mocks.tenantSubscriptionFindMany.mockResolvedValue([]);
    mocks.tenantSubscriptionUpdateMany.mockResolvedValue({ count: 1 });
    mocks.subscriptionFindFirst.mockResolvedValue(null);
    mocks.licenseCreate.mockResolvedValue({});
    mocks.licenseFindFirst.mockResolvedValue(null);
    mocks.licenseUpdate.mockResolvedValue({});
    mocks.licenseUpdateMany.mockResolvedValue({ count: 1 });
    mocks.usageCounterCreate.mockResolvedValue({});
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 0 });
    mocks.usageCounterUpsert.mockResolvedValue({ tenantId: "tenant-preview-test", transactionCount: 1 });
    mocks.accountCreate.mockResolvedValue({});
  });

  afterEach(() => vi.restoreAllMocks());

  it("defines the exact canonical plan limits", () => {
    expect(SAAS_PLAN_CATALOG.TRIAL).toMatchObject({
      transactionLimit: 200, warningThreshold: 180, durationDays: 30, maxBranches: 1, maxUsers: 1
    });
    expect(SAAS_PLAN_CATALOG.BASIC).toMatchObject({ transactionLimit: -1, maxBranches: 1, maxUsers: 3 });
    expect(SAAS_PLAN_CATALOG.BUSINESS).toMatchObject({ transactionLimit: -1, maxBranches: 5, maxUsers: 15 });
    expect(SAAS_PLAN_CATALOG.ENTERPRISE).toMatchObject({ transactionLimit: -1, maxBranches: -1, maxUsers: -1 });
    expect(SAAS_WARNING_THRESHOLD).toBe(180);
  });

  it("creates only missing plan rows without overwriting existing plan values", async () => {
    await SaasService.seedSubscriptionPlans();
    expect(mocks.planUpsert).toHaveBeenCalledTimes(4);
    const trialUpsert = mocks.planUpsert.mock.calls.find(([args]: any[]) => args.where.code === "TRIAL")?.[0];
    const basicUpsert = mocks.planUpsert.mock.calls.find(([args]: any[]) => args.where.code === "BASIC")?.[0];
    expect(trialUpsert.update).toEqual({ transactionLimit: 200, durationDays: 30 });
    expect(basicUpsert.update).toEqual({ transactionLimit: -1 });
    expect(basicUpsert.update).not.toHaveProperty("price");
    expect(basicUpsert.update).not.toHaveProperty("name");
  });

  it("provisions a new tenant, branch, owner, trial subscription and license atomically", async () => {
    await SaasService.registerTenantWorkflow({
      username: "preview_owner",
      passwordHash: "test-hash",
      tenantName: "Preview Test Tenant",
      branchName: "Main",
      planCode: "BUSINESS",
    });

    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.planFindUnique).toHaveBeenCalledWith({ where: { code: "TRIAL" } });
    expect(mocks.tenantSubscriptionCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "tenant-preview-test",
        planId: "trial-plan-id",
        isActive: true,
      }),
    });
    expect(mocks.usageCounterCreate).toHaveBeenCalledWith({
      data: { tenantId: "tenant-preview-test", transactionCount: 0 },
    });
    expect(mocks.licenseCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ tenantId: "tenant-preview-test", isActive: true, expiresAt: expect.any(Date) }),
    });
    const trialEndDate = mocks.tenantSubscriptionCreate.mock.calls[0][0].data.endDate as Date;
    expect(trialEndDate.getUTCFullYear()).toBe(9999);
    expect(mocks.licenseCreate.mock.calls[0][0].data.expiresAt).toEqual(trialEndDate);
  });

  it("exempts an active PLATFORM_OWNER even when the tenant has no subscription", async () => {
    mocks.userFindUnique.mockResolvedValue({ role: "PLATFORM_OWNER", isActive: true });
    mocks.subscriptionFindFirst.mockResolvedValue(null);
    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test", "platform-owner")).resolves.toMatchObject({
      allowed: true, current: 0, limit: -1, status: "ACTIVE", blockReason: null,
    });
    expect(mocks.userFindUnique).toHaveBeenCalledWith({
      where: { id: "platform-owner" }, select: { role: true, isActive: true },
    });
    expect(mocks.subscriptionFindFirst).not.toHaveBeenCalled();
  });

  it("exempts an active PLATFORM_OWNER even when the tenant subscription is expired", async () => {
    mocks.userFindUnique.mockResolvedValue({ role: "PLATFORM_OWNER", isActive: true });
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true, endDate: new Date(Date.now() - 1000),
      plan: { code: "TRIAL", transactionLimit: 200 },
    });
    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test", "platform-owner")).resolves.toMatchObject({
      allowed: true, limit: -1, status: "ACTIVE", blockReason: null,
    });
    expect(mocks.subscriptionFindFirst).not.toHaveBeenCalled();
  });

  it("allows an expired-by-date TRIAL below 200 operations because trial is usage-bound", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({ isActive: true, endDate: new Date(Date.now() - 86400000), plan: { code: "TRIAL", transactionLimit: 200 } });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 199 });
    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test")).resolves.toMatchObject({ allowed: true, current: 199, limit: 200, status: "WARNING", blockReason: null });
  });

  it("allows an active trial below 200 operations and reports the canonical limit", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      endDate: new Date(Date.now() + 86400000),
      plan: { code: "TRIAL", transactionLimit: 200 },
    });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 12 });
    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test")).resolves.toMatchObject({
      allowed: true, current: 12, limit: 200, status: "TRIAL",
    });
  });

  it("returns WARNING at exactly 180 operations and the canonical tenant limits", async () => {
    mocks.tenantFindUnique.mockResolvedValue({ id: "tenant-preview-test", name: "Preview Test Tenant" });
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 86400000),
      plan: { code: "TRIAL", transactionLimit: 200 },
    });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 180 });
    const status = await SaasService.getSubscriptionStatus("tenant-preview-test");
    expect(mocks.subscriptionFindFirst).toHaveBeenCalledWith({
      where: { tenantId: "tenant-preview-test" },
      orderBy: [
        { isActive: "desc" },
        { updatedAt: "desc" },
        { createdAt: "desc" },
      ],
      include: { plan: true },
    });
    expect(status).toMatchObject({
      plan: "TRIAL",
      subscriptionStatus: "WARNING",
      currentUsage: 180,
      transactionLimit: 200,
      warningThreshold: 180,
      maxBranches: 1,
      maxUsers: 1,
      isWarning: true,
      isBlocked: false,
      blockReason: null,
    });
  });

  it("keeps an active subscription with no endDate unexpired, matching the guard and plan-limit checks", async () => {
    mocks.tenantFindUnique.mockResolvedValue({ id: "tenant-preview-test", name: "Preview Test Tenant" });
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      startDate: new Date(Date.now() - 86400000),
      endDate: null,
      plan: { code: "BUSINESS", transactionLimit: -1 },
    });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 0 });

    const status = await SaasService.getSubscriptionStatus("tenant-preview-test");

    expect(status).toMatchObject({
      plan: "BUSINESS",
      subscriptionStatus: "ACTIVE",
      isBlocked: false,
      allowed: true,
      expiresAt: null,
    });
  });

  it("creates independent tenant-scoped provisioning graphs for two self-service signups", async () => {
    let tenantSequence = 0;
    mocks.tenantCreate.mockImplementation(async ({ data }: any) => ({ id: `tenant-${++tenantSequence}`, name: data.name }));
    mocks.branchCreate.mockImplementation(async ({ data }: any) => ({ id: `branch-${tenantSequence}`, code: data.code, name: data.name }));
    await SaasService.registerTenantWorkflow({ username: "owner_a", passwordHash: "hash-a", tenantName: "صيدلية A", branchName: "صيدلية A", planCode: "TRIAL" }, { tenantMembershipRole: "OWNER" });
    await SaasService.registerTenantWorkflow({ username: "owner_b", passwordHash: "hash-b", tenantName: "صيدلية B", branchName: "صيدلية B", planCode: "TRIAL" }, { tenantMembershipRole: "OWNER" });
    const accountTenantIds = mocks.accountCreate.mock.calls.map(([args]: any[]) => args.data.tenantId);
    expect(new Set(accountTenantIds)).toEqual(new Set(["tenant-1", "tenant-2"]));
    expect(mocks.usageCounterCreate.mock.calls.map(([args]: any[]) => args.data.tenantId)).toEqual(["tenant-1", "tenant-2"]);
    expect(mocks.branchUserCreate.mock.calls.map(([args]: any[]) => args.data.tenantId)).toEqual(["tenant-1", "tenant-2"]);
    expect(mocks.tenantSubscriptionCreate.mock.calls.map(([args]: any[]) => args.data.tenantId)).toEqual(["tenant-1", "tenant-2"]);
  });

  it("provisions an OWNER membership without promoting the global User role", async () => {
    await SaasService.registerTenantWorkflow({ username: "public_owner", passwordHash: "test-hash", tenantName: "صيدلية عامة", branchName: "صيدلية عامة", planCode: "TRIAL" }, { tenantMembershipRole: "OWNER" });
    expect(mocks.userCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ role: "TENANT_ADMIN" }) });
    expect(mocks.tenantUserCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ role: "OWNER" }) });
  });

  it("blocks trial mutations at the configured 200-operation limit", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      endDate: new Date(Date.now() - 86400000),
      plan: { code: "TRIAL", transactionLimit: 200 },
    });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 200 });
    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test")).resolves.toMatchObject({
      allowed: false, current: 200, limit: 200, status: "BLOCKED", blockReason: "TRIAL_LIMIT_REACHED",
    });
  });

  it("continues to block an ordinary active tenant user without a subscription", async () => {
    mocks.userFindUnique.mockResolvedValue({ role: "TENANT_ADMIN", isActive: true });
    mocks.subscriptionFindFirst.mockResolvedValue(null);
    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test", "tenant-admin")).resolves.toMatchObject({
      allowed: false, current: 0, limit: 0, status: "EXPIRED", blockReason: "NO_ACTIVE_SUBSCRIPTION",
    });
    expect(mocks.userFindUnique).toHaveBeenCalledWith({
      where: { id: "tenant-admin" }, select: { role: true, isActive: true },
    });
  });

  it("fails closed when a tenant has no active subscription", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue(null);
    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test")).resolves.toMatchObject({
      allowed: false, current: 0, limit: 0, status: "EXPIRED", blockReason: "NO_ACTIVE_SUBSCRIPTION",
    });
  });

  it("distinguishes no subscription from an expired 0/200 trial and a reached 200/200 limit", async () => {
    mocks.tenantFindUnique.mockResolvedValue({ id: "tenant-preview-test", name: "Preview Test Tenant" });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 0 });
    mocks.subscriptionFindFirst.mockResolvedValue(null);
    const absent = await SaasService.getSubscriptionStatus("tenant-preview-test");
    expect(absent).toMatchObject({ currentUsage: 0, transactionLimit: 200, isBlocked: true, blockReason: "NO_ACTIVE_SUBSCRIPTION" });

    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true, startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() - 1000), plan: { code: "TRIAL", transactionLimit: 200 },
    });
    const expiredTrial = await SaasService.getSubscriptionStatus("tenant-preview-test");
    expect(expiredTrial).toMatchObject({ currentUsage: 0, transactionLimit: 200, isBlocked: false, allowed: true, blockReason: null, expiresAt: null });

    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true, startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 86400000), plan: { code: "TRIAL", transactionLimit: 200 },
    });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 200 });
    const exhausted = await SaasService.getSubscriptionStatus("tenant-preview-test");
    expect(exhausted).toMatchObject({ currentUsage: 200, transactionLimit: 200, isBlocked: true, blockReason: "TRIAL_LIMIT_REACHED" });

    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true, endDate: new Date(Date.now() + 86400000),
      plan: { code: "UNKNOWN_PLAN", transactionLimit: -1 },
    });
    const unknown = await SaasService.getSubscriptionStatus("tenant-preview-test");
    expect(unknown).toMatchObject({ isBlocked: true, allowed: false, blockReason: "UNKNOWN_SUBSCRIPTION_PLAN" });
  });

  it("returns canonical branch and user limits from the server catalog", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      endDate: new Date(Date.now() + 86400000),
      plan: { code: "BUSINESS", transactionLimit: -1 },
    });
    await expect(SaasService.getTenantPlanLimits("tenant-preview-test")).resolves.toMatchObject({
      allowed: true, planCode: "BUSINESS", maxBranches: 5, maxUsers: 15,
    });
  });

  it("does not apply date expiry to TRIAL branch/user entitlement limits", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      endDate: new Date(Date.now() - 86400000),
      plan: { code: "TRIAL", transactionLimit: 200 },
    });
    await expect(SaasService.getTenantPlanLimits("tenant-preview-test")).resolves.toMatchObject({
      allowed: true, planCode: "TRIAL", maxBranches: 1, maxUsers: 1,
    });
  });

  it("fails closed when the stored subscription plan code is unknown", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      endDate: new Date(Date.now() + 86400000),
      plan: { code: "UNKNOWN_PLAN", transactionLimit: -1 },
    });
    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test")).resolves.toMatchObject({
      allowed: false, limit: 0, status: "EXPIRED", blockReason: "UNKNOWN_SUBSCRIPTION_PLAN",
    });
  });

  it("blocks an expired subscription even when isActive is true and the plan is unlimited", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      endDate: new Date(Date.now() - 1000),
      plan: { code: "BUSINESS", transactionLimit: -1 },
    });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 2 });
    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test")).resolves.toMatchObject({
      allowed: false, current: 2, limit: -1, status: "EXPIRED", blockReason: "SUBSCRIPTION_EXPIRED",
    });
  });

  it("renews the same paid plan from the farthest active future endDate and preserves UTC month-end", async () => {
    vi.useFakeTimers();
    const now = new Date("2027-01-01T12:00:00.000Z");
    vi.setSystemTime(now);
    mocks.tenantSubscriptionFindMany.mockResolvedValue([
      { endDate: new Date("2027-02-28T12:00:00.000Z"), plan: { code: "BUSINESS" } },
      { endDate: new Date("2027-03-31T12:00:00.000Z"), plan: { code: "BUSINESS" } },
      { endDate: new Date("2027-12-31T12:00:00.000Z"), plan: { code: "TRIAL" } },
      { endDate: new Date("2027-08-31T12:00:00.000Z"), plan: { code: "BASIC" } },
    ]);

    try {
      const result = await SaasService.activateSubscription({
        tenantId: "tenant-preview-test", planCode: "BUSINESS", durationMonths: 1,
      });
      expect(result.startsAt).toEqual(now);
      expect(result.expiresAt).toEqual(new Date("2027-04-30T12:00:00.000Z"));
      expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a paid subscription from now when upgrading from TRIAL regardless of the trial endDate", async () => {
    vi.useFakeTimers();
    const now = new Date("2027-01-01T12:00:00.000Z");
    vi.setSystemTime(now);
    mocks.tenantSubscriptionFindMany.mockResolvedValue([
      { endDate: new Date("2027-09-30T12:00:00.000Z"), plan: { code: "TRIAL" } },
    ]);
    try {
      const result = await SaasService.activateSubscription({
        tenantId: "tenant-preview-test", planCode: "BUSINESS", durationMonths: 1,
      });
      expect(result.startsAt).toEqual(now);
      expect(result.expiresAt).toEqual(new Date("2027-02-01T12:00:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a different paid plan from now instead of carrying the previous plan balance", async () => {
    vi.useFakeTimers();
    const now = new Date("2027-01-01T12:00:00.000Z");
    vi.setSystemTime(now);
    mocks.tenantSubscriptionFindMany.mockResolvedValue([
      { endDate: new Date("2027-09-30T12:00:00.000Z"), plan: { code: "BUSINESS" } },
    ]);
    try {
      const result = await SaasService.activateSubscription({
        tenantId: "tenant-preview-test", planCode: "BASIC", durationMonths: 1,
      });
      expect(result.startsAt).toEqual(now);
      expect(result.expiresAt).toEqual(new Date("2027-02-01T12:00:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a same-plan renewal from now when every matching active endDate is expired", async () => {
    vi.useFakeTimers();
    const now = new Date("2027-01-31T12:00:00.000Z");
    vi.setSystemTime(now);
    mocks.tenantSubscriptionFindMany.mockResolvedValue([
      { endDate: new Date("2026-12-15T12:00:00.000Z"), plan: { code: "BUSINESS" } },
    ]);
    try {
      const result = await SaasService.activateSubscription({
        tenantId: "tenant-preview-test", planCode: "BUSINESS", durationMonths: 1,
      });
      expect(result.startsAt).toEqual(now);
      expect(result.expiresAt).toEqual(new Date("2027-02-28T12:00:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the last day of February as the month-end anchor for the next UTC renewal", async () => {
    vi.useFakeTimers();
    const now = new Date("2027-01-01T12:00:00.000Z");
    vi.setSystemTime(now);
    mocks.tenantSubscriptionFindMany.mockResolvedValue([
      { endDate: new Date("2027-02-28T12:00:00.000Z"), plan: { code: "BUSINESS" } },
    ]);
    try {
      const result = await SaasService.activateSubscription({
        tenantId: "tenant-preview-test", planCode: "BUSINESS", durationMonths: 1,
      });
      expect(result.expiresAt).toEqual(new Date("2027-03-31T12:00:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("activates a subscription and license together in one transaction", async () => {
    mocks.licenseFindFirst.mockResolvedValue({ id: "license-1" });
    const result = await SaasService.activateSubscription({
      tenantId: "tenant-preview-test", planCode: "BUSINESS", durationMonths: 6,
    });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.tenantSubscriptionUpdateMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-preview-test", isActive: true }, data: { isActive: false },
    });
    expect(mocks.licenseUpdateMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-preview-test", isActive: true }, data: { isActive: false },
    });
    expect(mocks.tenantSubscriptionCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ tenantId: "tenant-preview-test", planId: "business-plan-id", isActive: true }),
    });
    expect(mocks.licenseUpdate).toHaveBeenCalledWith({
      where: { id: "license-1" }, data: expect.objectContaining({ isActive: true }),
    });
    expect(result.planCode).toBe("BUSINESS");
  });

  it("suspends subscription and license in one serializable transaction", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      id: "subscription-1", endDate: new Date(Date.now() + 86400000), isActive: true,
    });
    await expect(SaasService.setTenantSubscriptionActive({ tenantId: "tenant-preview-test", isActive: false }))
      .resolves.toMatchObject({ tenantId: "tenant-preview-test", isActive: false });
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(mocks.tenantSubscriptionUpdateMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-preview-test", isActive: true }, data: { isActive: false },
    });
    expect(mocks.licenseUpdateMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-preview-test", isActive: true }, data: { isActive: false },
    });
  });

  it("reactivates the latest unexpired subscription and its license atomically", async () => {
    const endDate = new Date(Date.now() + 86400000);
    mocks.subscriptionFindFirst.mockResolvedValue({ id: "subscription-2", endDate, isActive: false });
    mocks.licenseFindFirst.mockResolvedValue({ id: "license-1" });
    await expect(SaasService.setTenantSubscriptionActive({ tenantId: "tenant-preview-test", isActive: true }))
      .resolves.toMatchObject({ tenantId: "tenant-preview-test", isActive: true });
    expect(mocks.tenantSubscriptionUpdate).toHaveBeenCalledWith({
      where: { id: "subscription-2" }, data: { isActive: true },
    });
    expect(mocks.licenseUpdate).toHaveBeenCalledWith({
      where: { id: "license-1" }, data: { isActive: true, expiresAt: endDate },
    });
  });

  it("reactivates an old TRIAL by restoring its non-expiring subscription and license dates", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      id: "trial-old", endDate: new Date("2020-01-01T00:00:00.000Z"), isActive: false, plan: { code: "TRIAL" },
    });
    mocks.licenseFindFirst.mockResolvedValue({ id: "trial-license" });
    await expect(SaasService.setTenantSubscriptionActive({ tenantId: "tenant-preview-test", isActive: true }))
      .resolves.toMatchObject({ tenantId: "tenant-preview-test", isActive: true });
    const subscriptionUpdate = mocks.tenantSubscriptionUpdate.mock.calls[mocks.tenantSubscriptionUpdate.mock.calls.length - 1]?.[0];
    const licenseUpdate = mocks.licenseUpdate.mock.calls[mocks.licenseUpdate.mock.calls.length - 1]?.[0];
    expect(subscriptionUpdate.data.endDate.getUTCFullYear()).toBe(9999);
    expect(licenseUpdate.data.expiresAt.getUTCFullYear()).toBe(9999);
  });

  it("rejects missing tenants, missing subscriptions and expired reactivation", async () => {
    mocks.tenantFindUnique.mockResolvedValueOnce(null);
    await expect(SaasService.setTenantSubscriptionActive({ tenantId: "missing", isActive: false }))
      .rejects.toThrow("TENANT_NOT_FOUND");
    mocks.tenantFindUnique.mockResolvedValue({ id: "tenant-preview-test" });
    mocks.subscriptionFindFirst.mockResolvedValueOnce(null);
    await expect(SaasService.setTenantSubscriptionActive({ tenantId: "tenant-preview-test", isActive: true }))
      .rejects.toThrow("SUBSCRIPTION_NOT_FOUND");
    mocks.subscriptionFindFirst.mockResolvedValueOnce({ id: "expired", endDate: new Date(Date.now() - 1) });
    await expect(SaasService.setTenantSubscriptionActive({ tenantId: "tenant-preview-test", isActive: true }))
      .rejects.toThrow("SUBSCRIPTION_EXPIRED");
  });

  it("returns actual subscription history with plan name, price and dates", async () => {
    const startDate = new Date("2026-01-01T00:00:00.000Z");
    const endDate = new Date("2026-02-01T00:00:00.000Z");
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    mocks.tenantSubscriptionFindMany.mockResolvedValue([{
      id: "history-1", startDate, endDate, isActive: false, createdAt,
      plan: { code: "BUSINESS", name: "Business", price: "150.00" },
    }]);
    await expect(SaasService.getTenantSubscriptionHistory("tenant-preview-test")).resolves.toEqual([{
      id: "history-1", planCode: "BUSINESS", planName: "Business", price: 150, startDate, endDate, isActive: false, createdAt,
    }]);
    expect(mocks.tenantSubscriptionFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: "tenant-preview-test" }, orderBy: { createdAt: "desc" },
    }));
  });

  it("does not fall back to the global Prisma user model when a transaction client is supplied", async () => {
    mocks.userFindUnique.mockClear();
    await expect(SaasService.isPlatformOwner("platform-user", {} as any)).resolves.toBe(false);
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
  });

  it("recognizes PLATFORM_OWNER only from the active database user record", async () => {
    await expect(SaasService.isPlatformOwner("platform-user")).resolves.toBe(true);
    mocks.userFindUnique.mockResolvedValueOnce({ role: "ADMIN", isActive: true });
    await expect(SaasService.isPlatformOwner("admin-user")).resolves.toBe(false);
    mocks.userFindUnique.mockResolvedValueOnce({ role: "PLATFORM_OWNER", isActive: false });
    await expect(SaasService.isPlatformOwner("disabled-owner")).resolves.toBe(false);
  });
});


describe("SaaS posted-operation usage counter", () => {
  it("increments atomically with upsert and supports the caller transaction client", async () => {
    const transactionClient = { usageCounter: { upsert: vi.fn().mockResolvedValue({}) } };
    await expect(SaasService.incrementUsage("tenant-atomic", transactionClient)).resolves.toBe(true);
    expect(transactionClient.usageCounter.upsert).toHaveBeenCalledWith({
      where: { tenantId: "tenant-atomic" },
      create: { tenantId: "tenant-atomic", transactionCount: 1 },
      update: { transactionCount: { increment: 1 } },
    });
  });

  it("returns an explicit failure when the transactional counter write fails", async () => {
    const transactionClient = { usageCounter: { upsert: vi.fn().mockRejectedValue(new Error("counter unavailable")) } };
    await expect(SaasService.incrementUsage("tenant-atomic", transactionClient)).resolves.toBe(false);
  });
});
