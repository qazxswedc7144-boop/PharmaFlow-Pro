import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  role: "PLATFORM_OWNER" as string,
  platformOwnerVerified: true,
  tenantFindUnique: vi.fn(),
  isPlatformOwner: vi.fn(),
  activateSubscription: vi.fn(),
}));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    isConnected: () => true,
    tenant: { findUnique: mocks.tenantFindUnique },
  },
}));

vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: {
    isPlatformOwner: mocks.isPlatformOwner,
    activateSubscription: mocks.activateSubscription,
  },
}));

vi.mock("../middleware/auth.middleware.js", () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => {
    req.user = {
      userId: "actor-1",
      username: "platform-actor",
      role: mocks.role,
      tenantId: "TENANT-SESSION",
      branchId: null,
    };
    next();
  },
}));

import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { saasRouter } from "../modules/saas/saas.router.js";

describe("POST /api/saas/activate-subscription tenant-context integration", () => {
  let server: ReturnType<typeof appListen> | undefined;
  let baseUrl = "";

  function appListen() {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.user = {
        userId: "actor-1",
        username: "platform-actor",
        role: mocks.role,
        tenantId: "TENANT-SESSION",
        branchId: null,
      };
      next();
    });
    app.use("/api", tenantContextMiddleware);
    app.use("/api/saas", saasRouter);
    app.post("/api/invoices", (_req, res) => res.status(204).end());
    return app.listen(0);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.role = "PLATFORM_OWNER";
    mocks.platformOwnerVerified = true;
    mocks.tenantFindUnique.mockResolvedValue({
      id: "TENANT-SESSION",
      name: "Platform owner tenant",
      isActive: true,
      subscriptions: [],
    });
    mocks.isPlatformOwner.mockImplementation(async () => mocks.platformOwnerVerified);
    mocks.activateSubscription.mockResolvedValue({
      planCode: "BUSINESS",
      tenantId: "TENANT-TARGET",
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

  const activateForAnotherTenant = () => fetch(`${baseUrl}/api/saas/activate-subscription`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tenantId: "TENANT-TARGET",
      planCode: "BUSINESS",
      durationMonths: 12,
    }),
  });

  it("allows a database-verified PLATFORM_OWNER to activate another tenant without changing the request tenant context", async () => {
    const response = await activateForAnotherTenant();
    expect(response.status).toBe(200);
    expect(mocks.isPlatformOwner).toHaveBeenCalledWith("actor-1");
    expect(mocks.tenantFindUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "TENANT-SESSION" },
    }));
    expect(mocks.activateSubscription).toHaveBeenCalledWith({
      tenantId: "TENANT-TARGET",
      planCode: "BUSINESS",
      durationMonths: 12,
    });
  });

  it.each(["OWNER", "TENANT_ADMIN", "CASHIER"])("rejects %s with a clear 403 response", async (role) => {
    mocks.role = role;
    const response = await activateForAnotherTenant();
    const body = await response.json();
    expect(response.status).toBe(403);
    expect(body.message).toBe("هذا الإجراء مخصص لمالك المنصة السحابية الموثّق فقط.");
    expect(mocks.activateSubscription).not.toHaveBeenCalled();
    expect(mocks.isPlatformOwner).not.toHaveBeenCalled();
  });

  it("does not permit the body tenant override on any other API route", async () => {
    const response = await fetch(`${baseUrl}/api/invoices`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: "TENANT-TARGET" }),
    });
    const body = await response.json();
    expect(response.status).toBe(403);
    expect(body.error).toBe("TENANT_CONTEXT_MISMATCH");
    expect(mocks.activateSubscription).not.toHaveBeenCalled();
  });

  it("keeps tenant headers authoritative even for a verified PLATFORM_OWNER activation", async () => {
    const response = await fetch(`${baseUrl}/api/saas/activate-subscription`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tenant-id": "TENANT-TARGET" },
      body: JSON.stringify({ tenantId: "TENANT-TARGET", planCode: "BUSINESS", durationMonths: 12 }),
    });
    expect(response.status).toBe(403);
    expect(mocks.activateSubscription).not.toHaveBeenCalled();
  });

  it("rejects a forged PLATFORM_OWNER role when the database check fails", async () => {
    mocks.platformOwnerVerified = false;
    const response = await activateForAnotherTenant();
    const body = await response.json();
    expect(response.status).toBe(403);
    expect(body.message).toBe("هذا الإجراء مخصص لمالك المنصة السحابية الموثّق فقط.");
    expect(mocks.activateSubscription).not.toHaveBeenCalled();
  });
});
