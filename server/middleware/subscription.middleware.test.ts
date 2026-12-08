import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ checkSubscriptionLimit: vi.fn() }));
vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: { checkSubscriptionLimit: mocks.checkSubscriptionLimit },
}));
vi.mock("../security/jwtSecrets.js", () => ({
  getJwtSecret: () => "test-secret",
  isProductionRuntime: () => false,
}));

import { subscriptionGuard } from "./subscription.middleware.js";

describe("subscriptionGuard HTTP mutation coverage", () => {
  let server: ReturnType<typeof appListen> | undefined;
  let baseUrl = "";

  function appListen() {
    const app = express();
    app.use((req: any, _res, next) => {
      req.user = { userId: "user-a", tenantId: "TENANT-A" };
      next();
    });
    app.patch("/api/accounting/periods/:id/lock", subscriptionGuard, (_req, res) => res.json({ success: true }));
    app.post("/api/resource", subscriptionGuard, (_req, res) => res.json({ success: true }));
    return app.listen(0);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.checkSubscriptionLimit.mockResolvedValue({ allowed: false, current: 200, limit: 200, reason: "trial limit" });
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

  it("intercepts PATCH and blocks it when the subscription limit is exhausted", async () => {
    const response = await fetch(`${baseUrl}/api/accounting/periods/period-1/lock`, { method: "PATCH" });
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ error: "PAYMENT_REQUIRED", isBlocked: true });
    expect(mocks.checkSubscriptionLimit).toHaveBeenCalledWith("TENANT-A");
  });

  it("allows PATCH only when the server confirms the subscription is valid", async () => {
    mocks.checkSubscriptionLimit.mockResolvedValueOnce({ allowed: true, current: 179, limit: 200 });
    const response = await fetch(`${baseUrl}/api/accounting/periods/period-1/lock`, { method: "PATCH" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
  });
});
