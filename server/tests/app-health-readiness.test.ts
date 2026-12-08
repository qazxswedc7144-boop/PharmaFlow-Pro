import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";

const { queryRaw } = vi.hoisted(() => ({
  queryRaw: vi.fn(),
}));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    $queryRaw: queryRaw,
  },
}));

import { buildApp } from "../app.js";

describe("server health and readiness endpoints", () => {
  let server: Server;
  let baseUrl: string;
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    const app = buildApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Unable to determine health test server address");
        }
        baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DATABASE_URL = "postgresql://health-test.invalid/pharmaflow";
  });

  async function get(path: string) {
    const response = await fetch(`${baseUrl}${path}`);
    return {
      status: response.status,
      body: await response.json() as Record<string, unknown>,
    };
  }

  it("returns 200 and CONNECTED from /ready when the database responds", async () => {
    queryRaw.mockResolvedValueOnce([{ "?column?": 1 }]);

    const response = await get("/ready");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: "ok", database: "CONNECTED" });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("returns 503 and a safe unavailable status from /ready when the database query fails", async () => {
    queryRaw.mockRejectedValueOnce(new Error("secret database host and credentials"));

    const response = await get("/ready");

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ status: "degraded", database: "UNAVAILABLE" });
    expect(JSON.stringify(response.body)).not.toContain("secret database host");
    expect(JSON.stringify(response.body)).not.toContain("credentials");
    expect(JSON.stringify(response.body)).not.toContain("stack");
  });

  it("returns 503 from /ready when DATABASE_URL is missing without querying the database", async () => {
    delete process.env.DATABASE_URL;

    const response = await get("/ready");

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ status: "unavailable", database: "NOT_CONFIGURED" });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it.each(["/health", "/healthz", "/api/health", "/_ah/health"])(
    "treats %s as readiness and returns 503 when DATABASE_URL is missing",
    async (path) => {
      delete process.env.DATABASE_URL;

      const response = await get(path);

      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({ status: "unavailable", database: "NOT_CONFIGURED" });
    },
  );

  it.each(["/live", "/ping", "/_ah/start"])(
    "keeps %s alive with HTTP 200 while the database is unavailable",
    async (path) => {
      delete process.env.DATABASE_URL;
      queryRaw.mockRejectedValueOnce(new Error("database offline"));

      const response = await get(path);

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ status: "ok" });
      expect(response.body).not.toHaveProperty("database");
      expect(queryRaw).not.toHaveBeenCalled();
    },
  );
});
