import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  tenantContext: { tenantId: "tenant-test" } as { tenantId: string } | null,
  handlePreRequest: vi.fn(),
  resolveRequest: vi.fn(),
  releaseLock: vi.fn(),
}));

vi.mock("../context/tenantContext.js", () => ({
  getTenantContext: () => state.tenantContext,
}));

vi.mock("../modules/idempotency/idempotency.service.js", () => ({
  IdempotencyService: {
    handlePreRequest: state.handlePreRequest,
    resolveRequest: state.resolveRequest,
    releaseLock: state.releaseLock,
  },
}));

import { idempotencyMiddleware, shouldApplyIdempotency } from "../modules/idempotency/idempotency.middleware.js";
import { authenticateToken } from "../middleware/auth.middleware.js";

describe("Idempotency middleware eligibility and error disclosure", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    state.tenantContext = { tenantId: "tenant-test" };
  });

  it("only enables write methods and explicitly excludes sync pull", () => {
    expect(shouldApplyIdempotency({ method: "GET", path: "/api/invoices" } as any)).toBe(false);
    expect(shouldApplyIdempotency({ method: "POST", path: "/api/v1/sync/pull" } as any)).toBe(false);
    expect(shouldApplyIdempotency({ method: "POST", path: "/api/invoices/create" } as any)).toBe(true);
    expect(shouldApplyIdempotency({ method: "PATCH", path: "/api/invoices/1" } as any)).toBe(true);
    expect(shouldApplyIdempotency({ method: "DELETE", path: "/api/invoices/1" } as any)).toBe(true);
  });

  it("excludes sync-pull aliases using originalUrl when mounted under /api", () => {
    for (const originalUrl of [
      "/api/sync/pull",
      "/api/v1/sync/pull",
      "/sync/pull",
      "/v1/sync/pull",
    ]) {
      expect(shouldApplyIdempotency({
        method: "POST",
        path: originalUrl.startsWith("/api/") ? originalUrl.slice(4) : originalUrl,
        originalUrl,
      } as any)).toBe(false);
    }

    // Express strips /api from req.path for middleware mounted with app.use("/api", ...).
    expect(shouldApplyIdempotency({
      method: "POST",
      path: "/sync/pull",
      originalUrl: "/api/sync/pull?cursor=123",
    } as any)).toBe(false);
    expect(shouldApplyIdempotency({
      method: "POST",
      path: "/v1/sync/pull",
      originalUrl: "/api/v1/sync/pull",
    } as any)).toBe(false);
  });

  it("never returns stack traces or internal error messages in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    state.handlePreRequest.mockRejectedValueOnce(Object.assign(new Error("database credentials leaked"), {
      stack: "SECRET_STACK_TRACE",
    }));

    const req: any = {
      headers: { "idempotency-key": "test-key" },
      method: "POST",
      path: "/api/invoices/create",
      originalUrl: "/api/invoices/create",
      user: { userId: "user-test" },
      body: { tenantId: "tenant-test" },
    };
    const res: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };

    await idempotencyMiddleware(req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(500);
    const payload = res.json.mock.calls[0][0];
    expect(payload).not.toHaveProperty("stack");
    expect(payload.message).not.toContain("database credentials");
    expect(payload.message).not.toContain("SECRET_STACK_TRACE");
  });

  it("does not cache HTTP 423 ACCOUNTING_PERIOD_LOCKED and releases the lock before sending", async () => {
    state.handlePreRequest.mockResolvedValueOnce({ status: "PROCESS", hash: "hash-423" });
    state.releaseLock.mockResolvedValueOnce(undefined);
    state.resolveRequest.mockResolvedValueOnce(undefined);

    const events: string[] = [];
    let releaseDone!: () => void;
    state.releaseLock.mockReset();
    state.releaseLock.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        releaseDone = () => {
          events.push("releaseLock:done");
          resolve();
        };
      })
    );

    const req: any = {
      headers: { "idempotency-key": "idem-423-key" },
      method: "POST",
      path: "/api/invoices/post",
      originalUrl: "/api/invoices/post",
      user: { userId: "user-test" },
      body: { invoiceId: "inv-1", tenantId: "tenant-test" },
    };
    const originalSend = vi.fn(() => {
      events.push("originalSend");
      return res;
    });
    const res: any = {
      statusCode: 423,
      send: originalSend,
      on: vi.fn(),
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    const next = vi.fn();

    await idempotencyMiddleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);

    res.send(JSON.stringify({ error: "ACCOUNTING_PERIOD_LOCKED", message: "Period closed" }));
    expect(state.resolveRequest).not.toHaveBeenCalled();
    expect(state.releaseLock).toHaveBeenCalledWith("idem-423-key", "tenant-test");
    expect(originalSend).not.toHaveBeenCalled();

    releaseDone();
    await vi.waitFor(() => expect(originalSend).toHaveBeenCalledTimes(1));
    expect(events).toEqual(["releaseLock:done", "originalSend"]);
  });

  it("continues caching HTTP 200 and non-423 4xx responses under the existing policy", async () => {
    state.handlePreRequest.mockResolvedValue({ status: "PROCESS", hash: "hash-ok" });
    state.resolveRequest.mockResolvedValue(undefined);
    state.releaseLock.mockResolvedValue(undefined);

    for (const [statusCode, body] of [
      [200, { success: true }],
      [423, { error: "LOCK_CONFLICT" }],
      [400, { error: "VALIDATION_FAILED" }],
    ] as const) {
      state.resolveRequest.mockClear();
      state.releaseLock.mockClear();
      const req: any = {
        headers: { "idempotency-key": `idem-${statusCode}` },
        method: "POST",
        path: "/api/invoices/post",
        originalUrl: "/api/invoices/post",
        user: { userId: "user-test" },
        body: { invoiceId: "inv-1", tenantId: "tenant-test" },
      };
      const originalSend = vi.fn();
      const res: any = {
        statusCode,
        send: originalSend,
        on: vi.fn(),
        setHeader: vi.fn(),
      };
      await idempotencyMiddleware(req, res, vi.fn());
      res.send(JSON.stringify(body));

      // Response finalization persists the idempotency result asynchronously;
      // wait for the original response to be sent without weakening the assertion.
      await vi.waitFor(() => expect(originalSend).toHaveBeenCalledTimes(1));
      expect(state.resolveRequest).toHaveBeenCalledWith(`idem-${statusCode}`, statusCode, body, "tenant-test");
      expect(state.releaseLock).not.toHaveBeenCalled();
    }
  });
  it("fails closed for unauthenticated requests despite attacker-supplied tenant headers", async () => {
    state.tenantContext = { tenantId: "tenant-B" };
    const req: any = {
      headers: { "idempotency-key": "shared-key", "x-tenant-id": "tenant-B" },
      method: "POST", path: "/api/invoices/post", originalUrl: "/api/invoices/post",
      body: { tenantId: "tenant-B" },
    };
    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    const next = vi.fn();
    await idempotencyMiddleware(req, res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(state.handlePreRequest).not.toHaveBeenCalled();
  });

  it("uses tenant-A trusted context and ignores tenant-B spoofing for replay lookup", async () => {
    state.tenantContext = { tenantId: "tenant-A" };
    state.handlePreRequest.mockResolvedValueOnce({
      status: "REPLAY", code: 200, body: { tenantId: "tenant-A", secret: "A-only" },
    });
    const req: any = {
      headers: { "idempotency-key": "shared-key", "x-tenant-id": "tenant-B" },
      method: "POST", path: "/api/invoices/post", originalUrl: "/api/invoices/post",
      user: { userId: "user-A" }, body: { tenantId: "tenant-B" },
    };
    const res: any = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await idempotencyMiddleware(req, res, vi.fn());
    expect(state.handlePreRequest).toHaveBeenCalledWith(
      "shared-key", "/api/invoices/post", "POST", { tenantId: "tenant-B" }, "user-A", "tenant-A"
    );
    expect(res.json).toHaveBeenCalledWith({ tenantId: "tenant-A", secret: "A-only" });
  });

  it("rejects invalid/expired bearer sessions before idempotency can replay or lock", () => {
    const req: any = {
      headers: { "idempotency-key": "valid-session-key", authorization: "Bearer invalid-or-expired-token" },
      method: "POST", path: "/api/invoices/post", originalUrl: "/api/invoices/post",
      body: { tenantId: "tenant-A" },
    };
    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    const next = vi.fn();
    authenticateToken(req, res, () => { void idempotencyMiddleware(req, res, next); });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
    expect(state.handlePreRequest).not.toHaveBeenCalled();
  });

});

