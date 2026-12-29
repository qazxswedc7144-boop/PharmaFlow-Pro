import { assertProductionEncryptionKey } from "./productionEncryptionStartup.js";
import { isProductionRuntime } from "./jwtSecrets.js";

const DEVELOPMENT_ENCRYPTION_KEY = "pharmaflow-development-vault-key-32bytes!";

/** Shared environment preparation for traditional and serverless entrypoints. */
export function prepareRuntimeEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  assertProductionEncryptionKey(env);
  if (!isProductionRuntime(env) && !env.ENCRYPTION_KEY?.trim()) {
    env.ENCRYPTION_KEY = DEVELOPMENT_ENCRYPTION_KEY;
  }
  if (!env.DIRECT_URL && env.DATABASE_URL) {
    env.DIRECT_URL = env.DATABASE_URL;
  }
}
