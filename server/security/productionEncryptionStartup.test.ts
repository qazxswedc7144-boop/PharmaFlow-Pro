import { describe, expect, it } from "vitest";
import { assertProductionEncryptionKey } from "./productionEncryptionStartup.js";

describe("production encryption startup guard", () => {
  it.each([
    { NODE_ENV: "production", ENCRYPTION_KEY: "" },
    { NODE_ENV: "production", ENCRYPTION_KEY: "   " },
    { NODE_ENV: "test", VERCEL_ENV: "production", ENCRYPTION_KEY: "\t " }
  ])("rejects a missing or whitespace-only production key", (env) => {
    expect(() => assertProductionEncryptionKey(env as NodeJS.ProcessEnv)).toThrow(
      "FATAL: ENCRYPTION_KEY must be configured in production."
    );
  });

  it("does not impose a new key length or entropy rule on an existing key", () => {
    expect(() => assertProductionEncryptionKey({ NODE_ENV: "production", ENCRYPTION_KEY: "existing-compatible-key" } as NodeJS.ProcessEnv)).not.toThrow();
  });

  it("does not require a production key outside production", () => {
    expect(() => assertProductionEncryptionKey({ NODE_ENV: "test", VERCEL_ENV: "" } as NodeJS.ProcessEnv)).not.toThrow();
  });
});
