import serverless from "serverless-http";
import { createRequire } from "node:module";
import path from "node:path";

type NetlifyEvent = {
  path: string;
  httpMethod: string;
  headers: Record<string, string | undefined>;
  multiValueHeaders?: Record<string, string[] | undefined>;
  queryStringParameters?: Record<string, string | undefined> | null;
  multiValueQueryStringParameters?: Record<string, string[] | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
};

type NetlifyContext = Record<string, unknown>;
type NetlifyResponse = {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
  isBase64Encoded?: boolean;
};

type ServerlessHandler = (
  event: NetlifyEvent,
  context: NetlifyContext
) => Promise<NetlifyResponse>;

const require = createRequire(import.meta.url);
const PREVIEW_CONTEXTS = new Set(["deploy-preview", "branch-deploy"]);
const FUNCTION_BASE_PATH = "/.netlify/functions/api";

let cachedHandler: ServerlessHandler | null = null;

/**
 * Fail-closed environment gate. Never accept generic DATABASE_URL/DIRECT_URL
 * as the source of truth for a Netlify preview.
 */
export function configurePreviewRuntime(env: NodeJS.ProcessEnv = process.env): void {
  if (!PREVIEW_CONTEXTS.has(env.CONTEXT ?? "")) {
    throw new Error("Netlify API is available only in deploy-preview or branch-deploy contexts.");
  }

  const previewDatabaseUrl = env.PREVIEW_DATABASE_URL?.trim();
  const previewDirectUrl = env.PREVIEW_DIRECT_URL?.trim();
  const previewHost = env.PREVIEW_DATABASE_HOST?.trim().toLowerCase();
  const productionHost = env.PRODUCTION_DATABASE_HOST?.trim().toLowerCase();
  const knownProductionHosts = new Set([
    "db.lvxjgmrustmytfhkdzvr.supabase.co",
    productionHost,
  ]);
  const previewJwtSecret = env.PREVIEW_JWT_SECRET?.trim() ?? "";
  const previewRefreshSecret = env.PREVIEW_JWT_REFRESH_SECRET?.trim() ?? "";
  const previewEncryptionKey = env.PREVIEW_ENCRYPTION_KEY?.trim() ?? "";

  if (
    !previewDatabaseUrl ||
    !previewDirectUrl ||
    !previewHost ||
    !productionHost ||
    !previewJwtSecret ||
    !previewRefreshSecret ||
    !previewEncryptionKey
  ) {
    throw new Error("Required isolated preview runtime configuration is missing.");
  }

  let databaseUrl: URL;
  let directUrl: URL;
  try {
    databaseUrl = new URL(previewDatabaseUrl);
    directUrl = new URL(previewDirectUrl);
  } catch {
    throw new Error("Preview database URLs are invalid.");
  }

  const allowedProtocols = new Set(["postgres:", "postgresql:"]);
  const databaseHost = databaseUrl.hostname.toLowerCase();
  const directHost = directUrl.hostname.toLowerCase();

  if (
    !allowedProtocols.has(databaseUrl.protocol) ||
    !allowedProtocols.has(directUrl.protocol) ||
    databaseHost !== previewHost ||
    directHost !== previewHost ||
    knownProductionHosts.has(databaseHost) ||
    knownProductionHosts.has(directHost)
  ) {
    throw new Error("Preview database host validation failed; production database access is denied.");
  }

  if (
    Buffer.byteLength(previewJwtSecret, "utf8") < 32 ||
    Buffer.byteLength(previewRefreshSecret, "utf8") < 32 ||
    previewJwtSecret === previewRefreshSecret ||
    Buffer.byteLength(previewEncryptionKey, "utf8") < 32
  ) {
    throw new Error("Preview signing and encryption secrets do not meet the minimum requirements.");
  }

  // Explicitly override any inherited generic DB values. The application and
  // Prisma schema continue to use their established variable names internally.
  env.DATABASE_URL = previewDatabaseUrl;
  env.DIRECT_URL = previewDirectUrl;
  env.JWT_SECRET = previewJwtSecret;
  env.JWT_REFRESH_SECRET = previewRefreshSecret;
  env.ENCRYPTION_KEY = previewEncryptionKey;
  env.NODE_ENV = "production";
}

export const handler = async (
  event: NetlifyEvent,
  context: NetlifyContext
): Promise<NetlifyResponse> => {
  try {
    configurePreviewRuntime();

    if (!cachedHandler) {
      const bundlePath = path.resolve(process.cwd(), "dist/serverless.cjs");
      const bundle = require(bundlePath) as {
        buildServerlessApp: () => Promise<unknown>;
      };
      const app = await bundle.buildServerlessApp();
      cachedHandler = serverless(app as never, {
        basePath: FUNCTION_BASE_PATH,
      }) as unknown as ServerlessHandler;
    }

    return await cachedHandler(event, context);
  } catch {
    // Do not log exception objects: bootstrap failures can contain connection
    // details. The client receives a stable, non-sensitive error only.
    console.error("[Netlify Preview] API bootstrap rejected or unavailable.");
    return {
      statusCode: 503,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
      body: JSON.stringify({ error: "PREVIEW_RUNTIME_UNAVAILABLE" }),
    };
  }
};
