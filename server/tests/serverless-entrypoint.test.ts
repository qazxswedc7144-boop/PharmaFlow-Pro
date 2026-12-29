import { afterEach, describe, expect, it, vi } from "vitest";

const { buildAppMock } = vi.hoisted(() => ({ buildAppMock: vi.fn(() => ({ serverlessHandler: true })) }));
vi.mock("../app.js", () => ({ buildApp: buildAppMock }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  buildAppMock.mockClear();
});

describe("serverless entrypoint isolation", () => {
  it("builds only the Express app and does not register server signal listeners", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("ENCRYPTION_KEY", "test-encryption-key");
    const sigtermListeners = process.listenerCount("SIGTERM");
    const sigintListeners = process.listenerCount("SIGINT");

    const { buildServerlessApp } = await import("../../serverless.js");
    const app = await buildServerlessApp();

    expect(buildAppMock).toHaveBeenCalledOnce();
    expect(buildAppMock).toHaveBeenCalledWith({ logHttp: false });
    expect(app).toEqual({ serverlessHandler: true });
    expect(process.listenerCount("SIGTERM")).toBe(sigtermListeners);
    expect(process.listenerCount("SIGINT")).toBe(sigintListeners);
  });
});
