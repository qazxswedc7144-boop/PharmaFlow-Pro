import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";

vi.mock("../database/prisma.js", () => ({
  prisma: {
    $queryRaw: vi.fn(),
  },
}));

import { buildApp } from "../app.js";
import { prisma } from "../database/prisma.js";

describe("server health and readiness endpoints", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = buildApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Test server did not bind to a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DATABASE_URL = "postgresql://health-test.invalid/pharmaflow";
  });

  it("returns 200 from /ready only when the database query succeeds", async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ "?column?": 1 }] as never);

    const response = await fetch(`${baseUrl}/ready`);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: "ok", database: "CONNECTED" });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("returns 503 with a safe degraded status when the database is unavailable", async () => {
    vi.mocked(prisma.$queryRaw).mockRejectedValue(
      new Error("connection failed: postgresql://private-user:private-password@db.invalid")
    );

    const response = await fetch(`${baseUrl}/ready`);
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({ status: "degraded", database: "UNAVAILABLE" });
    expect(JSON.stringify(body)).not.toContain("private-password");
    expect(JSON.stringify(body)).not.toContain("stack");
  });

  it("returns 503 with NOT_CONFIGURED when DATABASE_URL is absent", async () => {
    delete process.env.DATABASE_URL;

    const response = await fetch(`${baseUrl}/ready`);
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({ status: "unavailable", database: "NOT_CONFIGURED" });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it.each(["/live", "/ping", "/_ah/start"])(
    "keeps %s alive with HTTP 200 while the database is unavailable",
    async (path) => {
      delete process.env.DATABASE_URL;
      vi.mocked(prisma.$queryRaw).mockRejectedValue(new Error("database unavailable"));

      const response = await fetch(`${baseUrl}${path}`);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toMatchObject({ status: "ok" });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    }
  );
});
