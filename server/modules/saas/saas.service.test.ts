import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  planUpsert: vi.fn(),
  planFindUnique: vi.fn(),
  tenantCreate: vi.fn(),
  userCreate: vi.fn(),
  tenantUserCreate: vi.fn(),
  branchCreate: vi.fn(),
  branchSettingsCreate: vi.fn(),
  branchUserCreate: vi.fn(),
  tenantSubscriptionCreate: vi.fn(),
  licenseCreate: vi.fn(),
  usageCounterCreate: vi.fn(),
  accountCreate: vi.fn(),
  subscriptionFindFirst: vi.fn(),
  usageCounterFindUnique: vi.fn()
}));

vi.mock("../../database/prisma.js", () => ({
  prisma: {
    subscriptionPlan: {
      upsert: mocks.planUpsert,
      findUnique: mocks.planFindUnique
    },
    tenant: { create: mocks.tenantCreate },
    user: { create: mocks.userCreate },
    tenantUser: { create: mocks.tenantUserCreate },
    branch: { create: mocks.branchCreate },
    branchSettings: { create: mocks.branchSettingsCreate },
    branchUser: { create: mocks.branchUserCreate },
    tenantSubscription: {
      create: mocks.tenantSubscriptionCreate,
      findFirst: mocks.subscriptionFindFirst
    },
    license: { create: mocks.licenseCreate },
    usageCounter: {
      create: mocks.usageCounterCreate,
      findUnique: mocks.usageCounterFindUnique
    },
    account: { create: mocks.accountCreate }
  }
}));

import { SaasService } from "./saas.service.js";

describe("SaaS trial subscription provisioning", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.planUpsert.mockResolvedValue({});
    mocks.planFindUnique.mockResolvedValue({
      id: "trial-plan-id",
      code: "TRIAL",
      name: "خطة تجريبية",
      durationDays: 30,
      transactionLimit: 200
    });
    mocks.tenantCreate.mockResolvedValue({ id: "tenant-preview-test", name: "Preview Test Tenant" });
    mocks.userCreate.mockResolvedValue({ id: "owner-preview-test", username: "preview_owner", role: "TENANT_ADMIN" });
    mocks.tenantUserCreate.mockResolvedValue({});
    mocks.branchCreate.mockResolvedValue({ id: "branch-preview-test", code: "BRH-TEST", name: "Main" });
    mocks.branchSettingsCreate.mockResolvedValue({});
    mocks.branchUserCreate.mockResolvedValue({});
    mocks.tenantSubscriptionCreate.mockResolvedValue({});
    mocks.licenseCreate.mockResolvedValue({});
    mocks.usageCounterCreate.mockResolvedValue({});
    mocks.accountCreate.mockResolvedValue({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("provisions a new tenant with an active TRIAL subscription and a fresh usage counter", async () => {
    await SaasService.registerTenantWorkflow({
      username: "preview_owner",
      passwordHash: "test-hash",
      tenantName: "Preview Test Tenant",
      branchName: "Main",
      planCode: "TRIAL"
    });

    expect(mocks.tenantSubscriptionCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "tenant-preview-test",
        planId: "trial-plan-id",
        isActive: true
      })
    });
    expect(mocks.usageCounterCreate).toHaveBeenCalledWith({
      data: { tenantId: "tenant-preview-test", transactionCount: 0 }
    });
    expect(mocks.licenseCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "tenant-preview-test",
        isActive: true
      })
    });
  });

  it("allows mutations for an active trial tenant while it remains below its transaction limit", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      plan: { code: "TRIAL", transactionLimit: 200 }
    });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 12 });

    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test")).resolves.toEqual({
      allowed: true,
      current: 12,
      limit: 200
    });
  });

  it("blocks trial mutations at the configured 200-operation limit", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue({
      isActive: true,
      plan: { code: "TRIAL", transactionLimit: 200 }
    });
    mocks.usageCounterFindUnique.mockResolvedValue({ transactionCount: 200 });

    const result = await SaasService.checkSubscriptionLimit("tenant-preview-test");
    expect(result.allowed).toBe(false);
    expect(result.current).toBe(200);
    expect(result.limit).toBe(200);
    expect(result.reason).toContain("200");
  });

  it("fails closed when a tenant has no active subscription", async () => {
    mocks.subscriptionFindFirst.mockResolvedValue(null);

    await expect(SaasService.checkSubscriptionLimit("tenant-preview-test")).resolves.toMatchObject({
      allowed: false,
      current: 0,
      limit: 0
    });
  });
});
