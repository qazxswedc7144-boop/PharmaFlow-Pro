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

  it("preserves compatibility for an existing short key unless enforcement is explicitly enabled", () => {
    expect(() => assertProductionEncryptionKey({
      NODE_ENV: "production",
      ENCRYPTION_KEY: "existing-compatible-key"
    } as NodeJS.ProcessEnv)).not.toThrow();
  });

  it("rejects a new short key when minimum-length enforcement is enabled", () => {
    expect(() => assertProductionEncryptionKey({
      NODE_ENV: "production",
      ENCRYPTION_KEY: "short-key",
      ENCRYPTION_KEY_REQUIRE_MIN_LENGTH: "true"
    } as NodeJS.ProcessEnv)).toThrow(
      "FATAL: ENCRYPTION_KEY must be at least 32 UTF-8 bytes when minimum-length enforcement is enabled."
    );
  });

  it("accepts a new key containing at least 32 UTF-8 bytes when enforcement is enabled", () => {
    expect(() => assertProductionEncryptionKey({
      NODE_ENV: "production",
      ENCRYPTION_KEY: "a".repeat(32),
      ENCRYPTION_KEY_REQUIRE_MIN_LENGTH: "true"
    } as NodeJS.ProcessEnv)).not.toThrow();
  });

  it("measures UTF-8 bytes rather than JavaScript character count", () => {
    expect(() => assertProductionEncryptionKey({
      NODE_ENV: "production",
      ENCRYPTION_KEY: "é".repeat(16),
      ENCRYPTION_KEY_REQUIRE_MIN_LENGTH: "true"
    } as NodeJS.ProcessEnv)).not.toThrow();
  });

  it("does not require a production key outside production", () => {
    expect(() => assertProductionEncryptionKey({ NODE_ENV: "test", VERCEL_ENV: "" } as NodeJS.ProcessEnv)).not.toThrow();
  });
});
