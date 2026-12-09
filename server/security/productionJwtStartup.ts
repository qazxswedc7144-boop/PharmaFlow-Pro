import { isProductionRuntime } from "./jwtSecrets.js";

/**
 * Production startup guard for JWT signing secrets.
 * Deliberately does not inject or generate production secrets.
 */
function isProductionRuntimeForEnv(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "production" || env.VERCEL_ENV === "production";
}

export function assertProductionJwtSecrets(
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!isProductionRuntimeForEnv(env)) return;

  const access = env.JWT_SECRET?.trim() || "";
  const refresh = env.JWT_REFRESH_SECRET?.trim() || "";

  if (
    Buffer.byteLength(access, "utf8") < 32 ||
    Buffer.byteLength(refresh, "utf8") < 32 ||
    access === refresh
  ) {
    throw new Error("FATAL: Missing or invalid JWT secrets in production");
  }
}
