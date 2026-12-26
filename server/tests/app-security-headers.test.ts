import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";

const { queryRaw } = vi.hoisted(() => ({ queryRaw: vi.fn() }));

vi.mock("../database/prisma.js", () => ({
  prisma: { $queryRaw: queryRaw },
}));

import { buildApp } from "../app.js";

describe("application security response headers", () => {
  let server: Server | undefined;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalDatabaseUrl = process.env.DATABASE_URL;

  async function startServer(nodeEnv: string): Promise<string> {
    process.env.NODE_ENV = nodeEnv;
    const app = buildApp();
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
      server.once("error", reject);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to determine test server address");
    return `http://127.0.0.1:${address.port}`;
  }

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      server = undefined;
    }
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    vi.clearAllMocks();
  });

  async function expectSecurityHeaders(baseUrl: string, path: string, secure = false): Promise<Headers> {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: secure ? { "x-forwarded-proto": "https" } : undefined,
    });
    if (path.includes("404_probe")) expect(response.status).toBe(404);
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(response.headers.get("x-xss-protection")).toBe("0");
    expect(response.headers.get("x-powered-by")).toBeNull();
    return response.headers;
  }

  it.each([
    "/live",
    "/ping",
    "/_ah/start",
    "/api/health",
    "/health",
    "/healthz",
    "/ready",
    "/_ah/health",
    "/api/auth/__security_headers_probe",
    "/api/v1/auth/__security_headers_probe",
    "/api/auth/__security_headers_404_probe",
  ])("applies security headers to %s", async path => {
    const baseUrl = await startServer("test");
    if (path.includes("health")) {
      queryRaw.mockResolvedValue([{ "?column?": 1 }]);
      process.env.DATABASE_URL = "postgresql://headers-test.invalid/db";
    }
    await expectSecurityHeaders(baseUrl, path);
  });

  it("enables HSTS in production without includeSubDomains", async () => {
    const baseUrl = await startServer("production");
    const headers = await expectSecurityHeaders(baseUrl, "/live", true);
    const hsts = headers.get("strict-transport-security");
    expect(hsts).toContain("max-age=31536000");
    expect(hsts).not.toContain("includeSubDomains");
  });

  it("does not emit HSTS outside production", async () => {
    const baseUrl = await startServer("test");
    const headers = await expectSecurityHeaders(baseUrl, "/live");
    expect(headers.get("strict-transport-security")).toBeNull();
  });
});
