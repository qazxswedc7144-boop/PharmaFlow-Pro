// server/services/observability/posthogLogs.ts
// PostHog Logs for the Node server, sent over OpenTelemetry (OTLP/HTTP).
// A dedicated logger: only lines emitted through `phLog` leave the process.
// The app's existing console / pino output is NOT routed here.
// Emitting never blocks: records are batched in the background and flushed at shutdown.

type Level = "debug" | "info" | "warn" | "error";

// OpenTelemetry SeverityNumber values (kept literal so no extra import is needed)
const SEVERITY: Record<Level, number> = { debug: 5, info: 9, warn: 13, error: 17 };

let providerPromise: Promise<{ provider: any; logger: any } | null> | null = null;
let warned = false;

function initProvider(): Promise<{ provider: any; logger: any } | null> {
  if (providerPromise) return providerPromise;

  providerPromise = (async () => {
    const token = process.env.POSTHOG_API_KEY;
    const host = process.env.POSTHOG_HOST;
    if (!token || !host) {
      if (!warned && process.env.NODE_ENV !== "production") {
        warned = true;
        const missing = !token ? "POSTHOG_API_KEY" : "POSTHOG_HOST";
        console.warn(
          `${missing} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missing} is configured`
        );
      }
      return null;
    }

    try {
      // The server is bundled to CJS, so load the ESM-only OTel packages with dynamic import
      const [sdkLogs, otlp, resources] = await Promise.all([
        Function("return import('@opentelemetry/sdk-logs')")(),
        Function("return import('@opentelemetry/exporter-logs-otlp-http')")(),
        Function("return import('@opentelemetry/resources')")(),
      ]);

      const exporter = new otlp.OTLPLogExporter({
        url: `${host.replace(/\/+$/, "")}/i/v1/logs`,
        headers: { Authorization: `Bearer ${token}` },
      });

      const provider = new sdkLogs.LoggerProvider({
        resource: resources.resourceFromAttributes({
          "service.name": "pharmaflow-server",
          "deployment.environment": process.env.NODE_ENV || "development",
        }),
        processors: [new sdkLogs.BatchLogRecordProcessor(exporter)],
      });

      // Take the logger from the provider we built, not the global logs API
      return { provider, logger: provider.getLogger("pharmaflow-server") };
    } catch (e) {
      console.warn("[POSTHOG] Failed to initialize log export:", e instanceof Error ? e.message : String(e));
      return null;
    }
  })();

  return providerPromise;
}

/** Emit one log line to PostHog Logs. Fire-and-forget; never throws or waits. */
export function phLog(level: Level, body: string, attributes: Record<string, string | number | boolean> = {}): void {
  initProvider()
    .then((ctx) => {
      ctx?.logger.emit({
        severityNumber: SEVERITY[level],
        severityText: level.toUpperCase(),
        body,
        attributes,
      });
    })
    .catch(() => {
      // logging must never affect the app
    });
}

/** Flush and close the log exporter at shutdown. Bounded so it can never hang exit. */
export async function shutdownPostHogLogs(): Promise<void> {
  if (!providerPromise) return;
  try {
    const ctx = await providerPromise;
    if (!ctx) return;
    await Promise.race([ctx.provider.shutdown(), new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch {
    // never block shutdown on logging
  }
}
