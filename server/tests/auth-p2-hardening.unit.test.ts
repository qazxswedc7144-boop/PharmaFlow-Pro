import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { AppLockService } from "../../src/services/AppLockService.js";
import { configurationService } from "../../src/services/config/configurationService.js";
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
import { authenticateToken } from "../middleware/auth.middleware.js";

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


  it("does not lock when AppLock is disabled, even after the inactivity threshold", () => {
    const lock = new AppLockService();
    lock.setSimpleLockEnabled(true);
    lock.setSimplePin("1234");
    (lock as any).lastActivityTime = Date.now() - 10 * 60 * 1000;
    expect(lock.hasUnlockCredential()).toBe(true);
    expect(lock.shouldLock()).toBe(false);
  });

  it("does not lock when AppLock is enabled but no in-memory unlock credential exists", () => {
    const lock = new AppLockService();
    lock.getSettings().is_enabled = true;
    (lock as any).lastActivityTime = Date.now() - 10 * 60 * 1000;
    expect(lock.hasUnlockCredential()).toBe(false);
    expect(lock.shouldLock()).toBe(false);
  });

  it("requires re-authentication for a restored startup session without an in-memory credential", () => {
    const lock = new AppLockService();
    lock.getSettings().is_enabled = true;
    expect(lock.getStartupLockAction(true)).toBe("reauthenticate");
    expect(lock.getStartupLockAction(false)).toBe("none");
  });

  it("restores persisted AppLock policy after reload and reauthenticates without a memory credential", async () => {
    const persistedSettings: Record<string, unknown> = {
      "system.app_lock_enabled": true,
      "system.app_lock_mode": "15m"
    };
    const readPersistedSetting = async (key: string) => persistedSettings[key];

    // Simulate a fresh page load: the service instance and all unlock credentials are new.
    const afterReload = new AppLockService();
    await afterReload.restoreSettings(readPersistedSetting);

    expect(afterReload.getSettings().is_enabled).toBe(true);
    expect(afterReload.getSettings().lock_mode).toBe("15m");
    expect(afterReload.hasUnlockCredential()).toBe(false);
    expect(afterReload.getStartupLockAction(true)).toBe("reauthenticate");
    expect(afterReload.getStatus()).toBe(false);
  });

  it("does not lock or sign out a first login when AppLock is not enabled", () => {
    const lock = new AppLockService();
    expect(lock.getStartupLockAction(true)).toBe("none");
    expect(lock.getStartupLockAction(false)).toBe("none");
    expect(lock.shouldLock()).toBe(false);
  });

  it("locks and verifies only an active non-empty simple PIN", () => {
    const lock = new AppLockService();
    lock.getSettings().is_enabled = true;
    lock.setSimplePin("  ");
    lock.setSimpleLockEnabled(true);
    expect(lock.hasUnlockCredential()).toBe(false);
    lock.setSimplePin("4826");
    (lock as any).lastActivityTime = Date.now() - 10 * 60 * 1000;

    expect(lock.hasUnlockCredential()).toBe(true);
    expect(lock.shouldLock()).toBe(true);
    expect(lock.verifySimplePin("4826")).toBe(true);
    expect(lock.verifySimplePin("0000")).toBe(false);
    lock.setSimpleLockEnabled(false);
    expect(lock.hasUnlockCredential()).toBe(false);
    expect(lock.shouldLock()).toBe(false);
  });

  it("locks with an in-memory PBKDF2 credential and rejects incorrect passwords", async () => {
    const lock = new AppLockService();
    lock.getSettings().is_enabled = true;
    expect(await lock.setPasswordCredential("Correct-AppLock-Password-2026!")).toBe(true);
    (lock as any).lastActivityTime = Date.now() - 10 * 60 * 1000;

    expect(lock.hasUnlockCredential()).toBe(true);
    expect(lock.shouldLock()).toBe(true);
    expect(await lock.verifyPassword("incorrect")).toBe(false);
    expect(await lock.verifyPassword("Correct-AppLock-Password-2026!")).toBe(true);
  });

  it("provides a safe LockScreen sign-out path that always exits the locked view", async () => {
    const signOut = vi.fn().mockResolvedValue(undefined);
    const onUnlock = vi.fn();
    const navigateToLogin = vi.fn();
    const { signOutFromLockScreen } = await import("../../src/layouts/LockScreen.js");

    await signOutFromLockScreen(signOut, onUnlock, navigateToLogin);

    expect(signOut).toHaveBeenCalledOnce();
    expect(onUnlock).toHaveBeenCalledOnce();
    expect(navigateToLogin).toHaveBeenCalledOnce();
  });

  it("still exits LockScreen when sign-out rejects after local session cleanup", async () => {
    const signOut = vi.fn().mockRejectedValue(new Error("remote revoke unavailable"));
    const onUnlock = vi.fn();
    const navigateToLogin = vi.fn();
    const { signOutFromLockScreen } = await import("../../src/layouts/LockScreen.js");

    await expect(signOutFromLockScreen(signOut, onUnlock, navigateToLogin)).rejects.toThrow(
      "remote revoke unavailable"
    );
    expect(onUnlock).toHaveBeenCalledOnce();
    expect(navigateToLogin).toHaveBeenCalledOnce();
  });

  it.each(["local-admin-token", "local-anything-token"])(
    "rejects local bypass bearer tokens in production (%s)",
    () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("VERCEL_ENV", "production");
      const req: any = {
        headers: { authorization: "Bearer local-admin-token" }
      };
      req.headers.authorization = `Bearer ${arguments[0]}`;
      const res = makeResponse();
      const next = vi.fn();

      authenticateToken(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    }
  );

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
