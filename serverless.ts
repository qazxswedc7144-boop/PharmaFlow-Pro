import type { Express } from "express";
import { assertProductionJwtSecrets } from "./server/security/productionJwtStartup.js";
import { prepareRuntimeEnvironment } from "./server/security/runtimeEnvironment.js";

// Validate required production secrets before loading the application graph.
assertProductionJwtSecrets();
prepareRuntimeEnvironment();

/** Serverless-only factory: no listener, Cron, replication workers, or signal hooks. */
export async function buildServerlessApp(): Promise<Express> {
  const { buildApp } = await import("./server/app.js");
  return buildApp({ logHttp: false });
}
