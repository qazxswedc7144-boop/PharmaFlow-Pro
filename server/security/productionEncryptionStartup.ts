import { isProductionRuntime } from "./jwtSecrets.js";

/** Production guard; key derivation stays unchanged for encrypted-data compatibility. */
export function assertProductionEncryptionKey(env: NodeJS.ProcessEnv = process.env): void {
  if (!isProductionRuntime(env)) return;
  if (!env.ENCRYPTION_KEY?.trim()) {
    throw new Error("FATAL: ENCRYPTION_KEY must be configured in production.");
  }
}
