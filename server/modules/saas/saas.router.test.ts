import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  role: "TENANT_ADMIN" as string,
  tenantId: "TENANT-A" as string,
  platformOwnerVerified: false,
  isPlatformOwner: vi.fn(),
  getPlatformOwnerMetrics: vi.fn(),
  getSubscriptionStatus: vi.fn(),
  seedSubscriptionPlans: vi.fn(),
  activateSubscription: vi.fn(),
  registerTenantWorkflow: vi.fn(),
  bcryptHash: vi.fn(),
}));

vi.mock("../../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = { userId: "actor-1", username: "actor", role: mocks.role, tenantId: mocks.tenantId };
    next();
  },
}));
vi.mock("./saas.service.js", () => ({
  SaasService: {
    isPlatformOwner: mocks.isPlatformOwner,
    getPlatformOwnerMetrics: mocks.getPlatformOwnerMetrics,
    getSubscriptionStatus: mocks.getSubscriptionStatus,
    seedSubscriptionPlans: mocks.seedSubscriptionPlans,
    activateSubscription: mocks.activateSubscription,
    registerTenantWorkflow: mocks.registerTenantWorkflow,
  },
}));
vi.mock("bcryptjs", () => ({ default: { hash: mocks.bcryptHash } }));

import { saasRouter } from "./saas.router.js";

describe("SaaS subscription security routes", () => {
  let server: ReturnType<typeof appListen> | undefined;
  let baseUrl = "";

  function appListen() {
    const app = express();
    app.use(express.json());
    app.use("/api/saas", saasRouter);
    return app.listen(0);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.role = "TENANT_ADMIN";
    mocks.tenantId = "TENANT-A";
    mocks.platformOwnerVerified = false;
    mocks.isPlatformOwner.mockImplementation(async () => mocks.platformOwnerVerified);
    mocks.getPlatformOwnerMetrics.mockResolvedValue({ totalTenants: 1 });
    mocks.getSubscriptionStatus.mockResolvedValue({
      tenantId: "TENANT-A", tenantName: "صيدلية أ", branchName: "الرئيسي",
      plan: "TRIAL", subscriptionStatus: "WARNING", currentUsage: 180,
      transactionLimit: 200, warningThreshold: 180, maxBranches: 1, maxUsers: 1,
      startsAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-31T00:00:00.000Z",
    });
    mocks.seedSubscriptionPlans.mockResolvedValue(undefined);
    mocks.activateSubscription.mockResolvedValue({ planCode: "BUSINESS" });
    mocks.bcryptHash.mockResolvedValue("password-hash");
    mocks.registerTenantWorkflow.mockResolvedValue({
      tenant: { id: "TENANT-NEW", name: "مؤسسة جديدة" },
      user: { id: "USER-NEW", username: "owner", role: "TENANT_ADMIN" },
      branch: { id: "BRANCH-NEW", code: "BRH-NEW" },
      plan: { name: "الخطة التجريبية" },
      licenseKey: "LICENSE-NEW",
    });
    server = appListen();
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server!.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      server = undefined;
    }
  });

  it("denies IDOR when a tenant user requests another tenant subscription", async () => {
    const response = await fetch(`${baseUrl}/api/saas/subscription-status/TENANT-B`);
    expect(response.status).toBe(403);
    expect(mocks.getSubscriptionStatus).not.toHaveBeenCalled();
  });

  it("allows a tenant user to read their subscription without passing tenantId", async () => {
    const response = await fetch(`${baseUrl}/api/saas/subscription-status`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(mocks.getSubscriptionStatus).toHaveBeenCalledWith("TENANT-A");
    expect(body.data).toMatchObject({
      tenantName: "صيدلية أ", branchName: "الرئيسي", warningThreshold: 180,
      maxBranches: 1, maxUsers: 1,
    });
  });

  it("returns explicit Enterprise exemption for a verified owner querying their own tenant", async () => {
    mocks.role = "PLATFORM_OWNER";
    mocks.platformOwnerVerified = true;
    const response = await fetch(`${baseUrl}/api/saas/subscription-status`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      subscriptionStatus: "ACTIVE", plan: "ENTERPRISE", transactionLimit: -1,
      isTrial: false, isBlocked: false, allowed: true,
      isPlatformOwnerExempt: true, blockReason: null,
    });
    expect(mocks.getSubscriptionStatus).toHaveBeenCalledWith("TENANT-A");
  });

  it("keeps the actual subscription evaluation when a verified owner queries another tenant", async () => {
    mocks.role = "PLATFORM_OWNER";
    mocks.platformOwnerVerified = true;
    const response = await fetch(`${baseUrl}/api/saas/subscription-status/TENANT-B`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(mocks.getSubscriptionStatus).toHaveBeenCalledWith("TENANT-B");
    expect(body.data).toMatchObject({ plan: "TRIAL", subscriptionStatus: "WARNING" });
    expect(body.data.isPlatformOwnerExempt).not.toBe(true);
  });

  it("denies ADMIN from metrics, plan seeding and subscription activation", async () => {
    mocks.role = "ADMIN";
    const metrics = await fetch(`${baseUrl}/api/saas/metrics`);
    const seed = await fetch(`${baseUrl}/api/saas/seed-plans`, { method: "POST" });
    const activate = await fetch(`${baseUrl}/api/saas/activate-subscription`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "TENANT-A", planCode: "BUSINESS", durationMonths: 12 }),
    });
    expect(metrics.status).toBe(403);
    expect(seed.status).toBe(403);
    expect(activate.status).toBe(403);
    expect(mocks.getPlatformOwnerMetrics).not.toHaveBeenCalled();
    expect(mocks.seedSubscriptionPlans).not.toHaveBeenCalled();
    expect(mocks.activateSubscription).not.toHaveBeenCalled();
  });

  it("requires the database-backed PLATFORM_OWNER identity for platform operations", async () => {
    mocks.role = "PLATFORM_OWNER";
    mocks.platformOwnerVerified = false;
    const response = await fetch(`${baseUrl}/api/saas/metrics`);
    expect(response.status).toBe(403);
    expect(mocks.getPlatformOwnerMetrics).not.toHaveBeenCalled();
  });

  it("allows verified PLATFORM_OWNER to activate a paid subscription", async () => {
    mocks.role = "PLATFORM_OWNER";
    mocks.platformOwnerVerified = true;
    const response = await fetch(`${baseUrl}/api/saas/activate-subscription`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "TENANT-A", planCode: "BUSINESS", durationMonths: 12 }),
    });
    expect(response.status).toBe(200);
    expect(mocks.activateSubscription).toHaveBeenCalledWith({
      tenantId: "TENANT-A", planCode: "BUSINESS", durationMonths: 12,
    });
  });

  it("forces public registration to TRIAL even when the client submits a paid plan", async () => {
    const response = await fetch(`${baseUrl}/api/saas/register-tenant`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "owner", password: "secret-password", tenantName: "مؤسسة جديدة",
        planCode: "ENTERPRISE",
      }),
    });
    expect(response.status).toBe(201);
    expect(mocks.registerTenantWorkflow).toHaveBeenCalledWith(expect.objectContaining({ planCode: "TRIAL" }));
  });
});
