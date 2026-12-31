import { TokenProvider } from "@/services/auth/tokenProvider";
import { unifiedTransport } from "@/shared/network/transport/unifiedTransport";

export const PHARMAFLOW_GEMINI_MODEL = "gemini-3.8-flash";

export interface GeminiRequestOptions {
  throwOnError?: boolean;
  signal?: AbortSignal;
}

function createAbortError(): Error {
  const error = new Error("تم إلغاء طلب Gemini.");
  error.name = "AbortError";
  return error;
}

function awaitWithAbort<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request;
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    request.then(
      (value) => { cleanup(); resolve(value); },
      (error: unknown) => { cleanup(); reject(error); }
    );
  });
}

/** Strict mode is opt-in to preserve legacy fallback behavior for unrelated AI callers. */
async function callAiProxy(model: string, contents: unknown, options: GeminiRequestOptions = {}): Promise<{ text: string; candidates: any[] }> {
  const { throwOnError = false, signal } = options;
  if (signal?.aborted) throw createAbortError();

  if (!TokenProvider.getAccessToken()) {
    if (throwOnError) throw new Error("Gemini authentication is unavailable: no access token.");
    return { text: "التحليلات في وضع عدم الاتصال حالياً. يرجى تسجيل الدخول أولاً لتفعيل نظام التحليلات الذكي.", candidates: [] };
  }

  try {
    const request = unifiedTransport.post<{ text?: string; candidates?: any[]; offline?: boolean }>(
      "/api/ai/generate-content", { model, contents }, { profile: "AI", signal }
    );
    // UnifiedTransport forwards signal to fetch. This race also releases the caller promptly
    // if cancellation occurs during its internal retry backoff (which is not itself abortable).
    const response = await awaitWithAbort(request, signal);
    if (signal?.aborted) throw createAbortError();
    if (response?.offline === true) {
      if (throwOnError) throw new Error("Gemini is offline: server API key is not configured.");
      return { text: response.text || "", candidates: response.candidates || [] };
    }
    const text = typeof response?.text === "string" ? response.text : "";
    if (!text.trim()) {
      if (throwOnError) throw new Error("Gemini returned an empty response.");
      return { text: "", candidates: response?.candidates || [] };
    }
    return { text, candidates: response?.candidates || [] };
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    if (throwOnError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[GeminiEngine Client] Proxy call info:", message);
    return { text: "النظام يعمل حالياً في وضع عدم الاتصال المستقل، أو أن هناك مشكلة مؤقتة في الاتصال بخدمة الذكاء الاصطناعي.", candidates: [] };
  }
}

export class GeminiEngine {
  static getClient() {
    return {
      models: {
        generateContent: async (options: { model: string; contents: unknown; signal?: AbortSignal; throwOnError?: boolean }) =>
          callAiProxy(options.model, options.contents, options)
      }
    };
  }

  static async generateInsight(prompt: string): Promise<string> {
    const response = await callAiProxy(PHARMAFLOW_GEMINI_MODEL, prompt);
    return response.text;
  }
}

export const ai = {
  getModel: (model: string = PHARMAFLOW_GEMINI_MODEL, options: GeminiRequestOptions = {}) => ({
    generateContent: async (contents: unknown) => callAiProxy(model, contents, options)
  }),
  generateInsight: GeminiEngine.generateInsight,
  models: {
    generateContent: async (options: { model: string; contents: unknown; signal?: AbortSignal; throwOnError?: boolean }) =>
      callAiProxy(options.model, options.contents, options)
  }
};
