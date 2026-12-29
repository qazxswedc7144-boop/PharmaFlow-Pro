import { isProductionRuntime } from "./jwtSecrets.js";

/**
 * Production guard. Existing keys retain their historical compatibility by default.
 * Enable ENCRYPTION_KEY_REQUIRE_MIN_LENGTH only after provisioning a new key of at
 * least 32 UTF-8 bytes; key derivation remains unchanged for encrypted-data compatibility.
 */
export function assertProductionEncryptionKey(env: NodeJS.ProcessEnv = process.env): void {
  if (!isProductionRuntime(env)) return;

  const key = env.ENCRYPTION_KEY;
  if (!key?.trim()) {
    throw new Error("FATAL: ENCRYPTION_KEY must be configured in production.");
  }

  if (env.ENCRYPTION_KEY_REQUIRE_MIN_LENGTH === "true" && Buffer.byteLength(key, "utf8") < 32) {
    throw new Error("FATAL: ENCRYPTION_KEY must be at least 32 UTF-8 bytes when minimum-length enforcement is enabled.");
  }
}
