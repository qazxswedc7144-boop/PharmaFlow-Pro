// server/services/ai/posthogGemini.ts
// PostHog AI Observability for the server's Gemini calls.
// Builds the Gemini client through PostHog's wrapper so every generateContent /
// generateContentStream call lands in PostHog as an $ai_generation event.
// When PostHog is not configured the plain @google/genai client is returned and
// the app behaves exactly as before.

import { randomUUID } from "crypto";

let posthogClient: any = null;
let posthogWarned = false;
let posthogEnabled = false;

async function getPostHogClient(): Promise<any> {
  if (posthogClient) return posthogClient;

  const token = process.env.POSTHOG_API_KEY;
  if (!token) {
    if (!posthogWarned && process.env.NODE_ENV !== "production") {
      posthogWarned = true;
      console.warn(
        "POSTHOG_API_KEY variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_API_KEY is configured"
      );
    }
    return null;
  }

  try {
    const mod = await Function("return import('posthog-node')")();
    posthogClient = new mod.PostHog(token, {
      host: process.env.POSTHOG_HOST,
      // Capture prompt and completion content. Set to true to exclude $ai_input / $ai_output_choices.
      privacyMode: false,
    });
    return posthogClient;
  } catch (e) {
    console.warn("[POSTHOG] Failed to initialize posthog-node client:", e instanceof Error ? e.message : String(e));
    return null;
  }
}

/**
 * Creates the Gemini client. Uses PostHog's wrapper when configured and falls
 * back to the plain @google/genai client otherwise.
 */
export async function createGeminiClient(options: Record<string, any>): Promise<any> {
  const ph = await getPostHogClient();
  if (ph) {
    try {
      const wrapped = await Function("return import('@posthog/ai/gemini')")();
      const client = new wrapped.GoogleGenAI({ ...options, posthog: ph });
      posthogEnabled = true;
      return client;
    } catch (e) {
      console.warn("[POSTHOG] Failed to initialize @posthog/ai Gemini wrapper:", e instanceof Error ? e.message : String(e));
    }
  }
  const mod = await Function("return import('@google/genai')")();
  return new mod.GoogleGenAI(options);
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9\-_~.@()!':|]/g, "_");
}

/**
 * Per-call PostHog parameters for the wrapped Gemini client.
 * - one $ai_session_id per user (the app has no conversation id; requests are stateless)
 * - one trace id per turn, shared by every model attempt (retries / model fallbacks) in it
 * Returns {} when the wrapper is not active so the plain SDK never sees extra params.
 */
export function buildPostHogAiParams(ctx: {
  feature: string;
  tenantId?: string | null;
  userId?: string | null;
}): Record<string, any> {
  if (!posthogEnabled) return {};
  const sessionScope = ctx.userId ? `user-${ctx.userId}` : ctx.tenantId ? `tenant-${ctx.tenantId}` : "server";
  const params: Record<string, any> = {
    posthogTraceId: randomUUID(),
    posthogProperties: {
      $ai_session_id: safeId(`pharmaflow-ai-${sessionScope}`),
      ai_feature: ctx.feature,
      ...(ctx.tenantId ? { tenant_id: ctx.tenantId } : {}),
    },
  };
  if (ctx.userId) params.posthogDistinctId = String(ctx.userId);
  return params;
}

/** Flush queued AI events on shutdown. Bounded so it can never hang exit. */
export async function shutdownPostHogAi(): Promise<void> {
  if (!posthogClient) return;
  try {
    await posthogClient.shutdown(3000);
  } catch {
    // never block shutdown on analytics
  }
}
