import { describe, expect, it } from "vitest";
import { prepareRuntimeEnvironment } from "./runtimeEnvironment.js";

describe("shared runtime environment preparation", () => {
  it("preserves development fallback and DIRECT_URL behavior", () => {
    const env = { NODE_ENV: "test", VERCEL_ENV: "", ENCRYPTION_KEY: "  ", DATABASE_URL: "postgresql://local/db" } as NodeJS.ProcessEnv;
    prepareRuntimeEnvironment(env);
    expect(env.ENCRYPTION_KEY).toBe("pharmaflow-development-vault-key-32bytes!");
    expect(env.DIRECT_URL).toBe("postgresql://local/db");
  });

  it("preserves an existing production encryption key unchanged", () => {
    const env = { NODE_ENV: "production", ENCRYPTION_KEY: "existing-production-key" } as NodeJS.ProcessEnv;
    prepareRuntimeEnvironment(env);
    expect(env.ENCRYPTION_KEY).toBe("existing-production-key");
  });

  it("fails closed on a whitespace-only production key", () => {
    const env = { NODE_ENV: "production", ENCRYPTION_KEY: " " } as NodeJS.ProcessEnv;
    expect(() => prepareRuntimeEnvironment(env)).toThrow("FATAL: ENCRYPTION_KEY must be configured in production.");
  });
});
