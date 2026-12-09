import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { AppLockService } from "../../src/services/AppLockService.js";
import { getJwtSecret } from "../security/jwtSecrets.js";

const mocks = vi.hoisted(() => ({
  checkSubscriptionLimit: vi.fn(),
  handlePreRequest: vi.fn(),
  releaseLock: vi.fn(),
  resolveRequest: vi.fn()
}));

vi.mock("../modules/saas/saas.service.js", () => ({
  SaasService: { checkSubscriptionLimit: mocks.checkSubscriptionLimit }
}));

vi.mock("../modules/idempotency/idempotency.service.js", () => ({
  IdempotencyService: {
    handlePreRequest: mocks.handlePreRequest,
    releaseLock: mocks.releaseLock,
    resolveRequest: mocks.resolveRequest
  }
}));

import { subscriptionGuard } from "../middleware/subscription.middleware.js";
import { idempotencyMiddleware } from "../modules/idempotency/idempotency.middleware.js";

function makeResponse() {
  const response: any = { statusCode: 200, headers: {} };
  response.status = vi.fn((status: number) => {
    response.statusCode = status;
    return response;
  });
  response.json = vi.fn((body: unknown) => {
    response.body = body;
    return response;
  });
  response.setHeader = vi.fn((name: string, value: string) => {
    response.headers[name] = value;
    return response;
  });
  response.on = vi.fn();
  response.send = vi.fn(() => response);
  return response;
}

describe("P2 authentication hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERCEL_ENV", "");
    mocks.checkSubscriptionLimit.mockResolvedValue({ allowed: true });
    mocks.handlePreRequest.mockResolvedValue({ status: "REPLAY", code: 200, body: { replay: true } });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fails closed when no local AppLock password verifier is configured", async () => {
    const lock = new AppLockService();
    expect(await lock.verifyPassword("any-password")).toBe(false);
  });

  it("verifies the configured AppLock password with a salted PBKDF2 credential", async () => {
    const lock = new AppLockService();
    const configured = await lock.setPasswordCredential("Correct-AppLock-Password-2026!");
    expect(configured).toBe(true);
    expect(await lock.verifyPassword("Wrong-AppLock-Password")).toBe(false);
    expect(await lock.verifyPassword("Correct-AppLock-Password-2026!")).toBe(true);
    lock.clearPasswordCredential();
    expect(await lock.verifyPassword("Correct-AppLock-Password-2026!")).toBe(false);
  });

  it("rejects HS384 bearer tokens in the subscription middleware", async () => {
    const token = jwt.sign(
      { userId: "hs384-user", tenantId: "hs384-tenant" },
      getJwtSecret(),
      { algorithm: "HS384", expiresIn: "5m" }
    );
    const req: any = {
      method: "POST",
      path: "/api/purchases",
      headers: { authorization: `Bearer ${token}` }
    };
    const res = makeResponse();
    const next = vi.fn();

    await subscriptionGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(mocks.checkSubscriptionLimit).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("does not trust HS384 bearer tokens for idempotency tenant context", async () => {
    const token = jwt.sign(
      { userId: "hs384-user", tenantId: "hs384-tenant" },
      getJwtSecret(),
      { algorithm: "HS384", expiresIn: "5m" }
    );
    const req: any = {
      method: "POST",
      path: "/api/purchases",
      originalUrl: "/api/purchases",
      headers: {
        authorization: `Bearer ${token}`,
        "idempotency-key": "hs384-idempotency-key"
      },
      body: {}
    };
    const res = makeResponse();
    const next = vi.fn();

    await idempotencyMiddleware(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(mocks.handlePreRequest).not.toHaveBeenCalled();
  });
});
