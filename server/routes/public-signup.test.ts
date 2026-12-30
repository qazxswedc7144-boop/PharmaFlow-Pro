import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  registerTenantWorkflow: vi.fn(),
  bcryptHash: vi.fn(),
}));

vi.mock("../database/prisma.js", () => ({
  prisma: { user: { findUnique: mocks.userFindUnique } },
  OfflineDatabaseError: class OfflineDatabaseError extends Error {},
}));
vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: { registerTenantWorkflow: mocks.registerTenantWorkflow },
}));
vi.mock("bcryptjs", () => ({ default: { hash: mocks.bcryptHash } }));

import { authRouter } from "./auth.routes.js";

describe("public multi-tenant self-service signup", () => {
  let server: any;
  let baseUrl = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.userFindUnique.mockResolvedValue(null);
    mocks.bcryptHash.mockResolvedValue("bcrypt-hash");
    mocks.registerTenantWorkflow.mockResolvedValue({
      tenant: { id: "tenant-new", name: "صيدلية جديدة" },
      user: { id: "user-new", username: "new-owner", role: "TENANT_ADMIN" },
      branch: { id: "branch-new", code: "BRH-NEW" },
      plan: { name: "الخطة التجريبية" },
      licenseKey: "LICENSE-NEW",
    });
    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json());
    app.use("/api/auth", authRouter);
    server = app.listen(0);
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server!.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to TCP port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
      server = undefined;
    }
  });

  async function signup(body: Record<string, unknown>, ip = "198.51.100.11") {
    return fetch(`${baseUrl}/api/auth/public-signup`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify(body),
    });
  }

  const validBody = (username: string) => ({
    pharmacyName: "صيدلية الاختبار",
    username,
    password: "StrongPass123",
  });

  it("provisions separate A/B tenant graphs as OWNER memberships while forcing TRIAL", async () => {
    const a = await signup(validBody("owner_a"), "198.51.100.21");
    const b = await signup(validBody("owner_b"), "198.51.100.22");
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(mocks.registerTenantWorkflow).toHaveBeenCalledTimes(2);
    for (const [data, options] of mocks.registerTenantWorkflow.mock.calls) {
      expect(data).toMatchObject({ tenantName: "صيدلية الاختبار", branchName: "صيدلية الاختبار", planCode: "TRIAL", passwordHash: "bcrypt-hash" });
      expect(options).toEqual({ tenantMembershipRole: "OWNER" });
    }
  });

  it.each(["tenantId", "branchId", "role", "planCode", "subscriptionStatus"])(
    "rejects client-controlled %s and never provisions a tenant",
    async (field) => {
      const response = await signup({ ...validBody("injected_user"), [field]: "attacker-value" }, "198.51.100.31");
      expect(response.status).toBe(400);
      expect(mocks.registerTenantWorkflow).not.toHaveBeenCalled();
    },
  );

  it("rejects fullName instead of silently dropping a field absent from the Prisma User schema", async () => {
    const response = await signup({ ...validBody("named_user"), fullName: "اسم كامل" }, "198.51.100.32");
    expect(response.status).toBe(400);
    expect(mocks.registerTenantWorkflow).not.toHaveBeenCalled();
  });

  it("returns Arabic 409 for a globally duplicated username", async () => {
    mocks.userFindUnique.mockResolvedValueOnce({ id: "existing-user", username: "taken_user" });
    const response = await signup(validBody("taken_user"), "198.51.100.33");
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.message).toContain("اسم المستخدم مستخدم بالفعل");
    expect(mocks.registerTenantWorkflow).not.toHaveBeenCalled();
  });

  it("returns Arabic 409 when the unique username constraint wins a concurrent signup race", async () => {
    mocks.registerTenantWorkflow.mockRejectedValueOnce({ code: "P2002", meta: { target: ["username"] } });
    const response = await signup(validBody("race_user"), "198.51.100.35");
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.message).toContain("اسم المستخدم مستخدم بالفعل");
  });

  it("uses the honeypot to avoid provisioning automated submissions", async () => {
    const response = await signup({ ...validBody("bot_user"), website: "filled-by-bot" }, "198.51.100.34");
    expect(response.status).toBe(202);
    expect(mocks.registerTenantWorkflow).not.toHaveBeenCalled();
  });

  it("enforces the dedicated five-attempt per-IP signup rate limit", async () => {
    for (let i = 0; i < 5; i += 1) {
      const response = await signup(validBody(`rate_user_${i}`), "198.51.100.41");
      expect(response.status).toBe(201);
    }
    const limited = await signup(validBody("rate_user_6"), "198.51.100.41");
    expect(limited.status).toBe(429);
    expect(mocks.registerTenantWorkflow).toHaveBeenCalledTimes(5);
  });

  it("keeps /api/auth/register protected by authentication and users.create", async () => {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "new-user", password: "StrongPass123", role: "OWNER", branchId: "branch" }),
    });
    expect(response.status).toBe(401);
  });
});
