// server/routes/ai.routes.ts
import { GoogleGenAI } from "@google/genai";
import { Router, Response } from "express";
import { authenticateToken, AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { requireAnyPermission, requirePermission } from "../middleware/permission.middleware.js";
import rateLimit from "express-rate-limit";
import { prisma } from "../database/prisma.js";
import { ServerAIPromptGuard } from "../services/ai-prompt-guard.js";

export const aiRouter = Router();
aiRouter.use(authenticateToken);
aiRouter.use(requirePermission("api.access"));

// 1. Enterprise-grade Rate Limiting specifically for AI proxy requests to prevent DDoS & billing spikes
const aiRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute window
  max: 15, // Max 15 requests per IP address per minute for security coverage
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "RATE_LIMIT_EXCEEDED",
    message: "لقد تجاوزت الحد الأقصى المسموح به لطلبات الذكاء الاصطناعي في هذه الدقيقة. يرجى الانتظار والمحاولة لاحقاً لحماية خوادم المؤسسة."
  },
  validate: { default: false }
});

// Apply rate limiter to all secure AI actions
aiRouter.use(aiRateLimiter);

// Tenant-wide logical quota limiter (sliding 1-minute window across all tenant users)
const MAX_TENANT_REQUESTS_PER_MINUTE = 60;

async function checkTenantQuota(tenantId: string): Promise<boolean> {
  try {
    const oneMinuteAgo = new Date(Date.now() - 60 * 1000);
    const count = await prisma.aiUsageLog.count({
      where: {
        tenantId,
        timestamp: { gte: oneMinuteAgo },
      },
    });
    return count < MAX_TENANT_REQUESTS_PER_MINUTE;
  } catch (err) {
    // If DB check fails, fail open so business ERP operations are never blocked
    return true;
  }
}

// Lazy initialization of GoogleGenAI client (avoids crashing on startup if credentials are not set)
let aiInstance: any = null;
let aiFastInstance: any = null;

async function getAiClient(timeoutMs?: number): Promise<any> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.warn("⚠️ Warning: GEMINI_API_KEY is not defined in the environment. AI features will fallback gracefully.");
  }
  if (timeoutMs) {
    if (!aiFastInstance) {
      aiFastInstance = new GoogleGenAI({
        apiKey: apiKey || "MOCK_KEY_OFFLINE",
        httpOptions: {
          timeout: timeoutMs,
          retryOptions: { attempts: 1 },
          headers: { 'User-Agent': 'aistudio-build' }
        }
      });
    }
    return aiFastInstance;
  }
  if (!aiInstance) {
    aiInstance = new GoogleGenAI({
      apiKey: apiKey || "MOCK_KEY_OFFLINE",
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' }
      }
    });
  }
  return aiInstance;
}

// 2. Maximum Prompt Length Protection against model abuse and buffer overflow attacks
const MAX_PROMPT_CHAR_LIMIT = 20000;

/**
 * Utility to recursively gather all prompt content string length
 */
function extractTextFromContents(contents: any): string {
  if (!contents) return "";
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) {
    return contents.map((item: any) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object") {
        if (item.text) return item.text;
        if (Array.isArray(item.parts)) {
          return item.parts.map((p: any) => p?.text || "").join(" ");
        }
        if (item.content) {
          return extractTextFromContents(item.content);
        }
      }
      return "";
    }).join(" ");
  }
  if (typeof contents === "object") {
    if (contents.text) return contents.text;
    if (Array.isArray(contents.parts)) {
      return contents.parts.map((p: any) => p?.text || "").join(" ");
    }
  }
  return "";
}

/**
 * Heuristic Token Estimator (~4.1 characters per token overall)
 */
function estimateTokensCount(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4.1));
}

/**
 * Gemini pricing standard calculator (Dynamic pricing for flash models)
 */
function calculateCost(tokensIn: number, tokensOut: number, model: string): number {
  const isFlash = model.includes("flash") || model.includes("flash-latest");
  // $0.075 / million input tokens, $0.30 / million output tokens
  const costPerMillionIn = isFlash ? 0.075 : 0.075;
  const costPerMillionOut = isFlash ? 0.30 : 0.30;
  
  const costIn = (tokensIn / 1_000_000) * costPerMillionIn;
  const costOut = (tokensOut / 1_000_000) * costPerMillionOut;
  return Number((costIn + costOut).toFixed(8));
}

/**
 * Robustly sanitizes errors returning to the client to avoid revealing security keys,
 * environment configuration, node stacks, or internal database schemas.
 */
function isQuotaExhaustedError(error: any): boolean {
  const errMsg = String(error?.message || error || "");
  return error?.status === 429 ||
    error?.statusCode === 429 ||
    error?.code === "RESOURCE_EXHAUSTED" ||
    /429|RESOURCE_EXHAUSTED|quota|tokens_per_model/i.test(errMsg);
}

function sanitizeError(error: any): string {
  const errMsg = error?.message || String(error);
  if (isQuotaExhaustedError(error)) {
    return "تم تجاوز حد الاستخدام المسموح لخدمة الذكاء الاصطناعي مؤقتاً (Quota Exceeded / 429). يرجى المحاولة بعد قليل.";
  }
  if (errMsg.includes("503") || errMsg.includes("UNAVAILABLE") || errMsg.includes("high demand") || errMsg.includes("overloaded") || errMsg.includes("Service Unavailable")) {
    return "نموذج الذكاء الاصطناعي يواجه ضغطاً مؤقتاً حالياً (503). يرجى المحاولة بعد قليل.";
  }
  let sanitized = errMsg
    .replace(/AI[-_]?KEY\s*=\s*[a-zA-Z0-9-_]+/gi, "AI_KEY=[REDACTED]")
    .replace(/AI[-_]?KEY/gi, "AI_KEY")
    .replace(/AI[-_]?SECRET/gi, "AI_SECRET")
    .replace(/mongodb:\/\/\S+/gi, "DATABASE_URL=[REDACTED]")
    .replace(/postgresql:\/\/\S+/gi, "DATABASE_URL=[REDACTED]")
    .replace(/\/home\/\S+/gi, "[REDACTED_PATH]")
    .replace(/C:\\\S+/gi, "[REDACTED_PATH]");
  
  if (sanitized.includes("ECONNREFUSED") || sanitized.includes("ERR_") || error?.stack) {
    return "فشل نظام التحليلات الذكي في إكمال الطلب بسبب خطأ اتصال داخلي آمن.";
  }
  return sanitized;
}

async function callGeminiWithRetry(
  client: any,
  options: any,
  maxRetries = 2,
  fallbackOnQuota = false
): Promise<any> {
  const modelsToTry = fallbackOnQuota
    ? [options.model || "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"]
    : [options.model, "gemini-3.6-flash", "gemini-3.8-flash", "gemini-flash-latest"];
  const uniqueModels = Array.from(new Set(modelsToTry.filter(Boolean)));

  let lastError: any = null;
  for (const m of uniqueModels) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await client.models.generateContent({
          ...options,
          model: m
        });
        response.__modelUsed = m;
        return response;
      } catch (err: any) {
        lastError = err;
        const errMsg = err?.message || String(err);
        if (isQuotaExhaustedError(err)) {
          // Quota errors are not transient retries on the same model: move immediately to the next model.
          if (fallbackOnQuota) break;
          throw new Error("تم تجاوز حد الاستخدام المسموح لخدمة الذكاء الاصطناعي مؤقتاً (Quota Exceeded / 429). يرجى المحاولة بعد قليل.");
        }
        const isUnavailable = errMsg.includes("503") || errMsg.includes("UNAVAILABLE") || errMsg.includes("high demand") || errMsg.includes("overloaded") || errMsg.includes("Service Unavailable");
        const isTimedOut = err?.name === "TimeoutError" || /timeout|timed out|deadline exceeded/i.test(errMsg);
        const isInvalidModel = /(?:model).*(?:not found|not supported|invalid|does not exist)|unknown model|404.*model/i.test(errMsg);
        if (fallbackOnQuota && (isUnavailable || isInvalidModel || isTimedOut)) {
          // The mobile client has a single 45s request budget. Do not spend it retrying
          // the same overloaded/invalid model; advance immediately to the next candidate.
          console.warn("[AI] Skipping model candidate", { model: m, reason: isInvalidModel ? "INVALID_MODEL" : isTimedOut ? "TIMEOUT" : "UNAVAILABLE" });
          break;
        }
        if (isUnavailable) {
          if (attempt < maxRetries) {
            await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 800));
            continue;
          }
        } else {
          throw err;
        }
      }
    }
  }
  throw lastError || new Error("الخدمة تواجه ضغطاً مؤقتاً حالياً (503). يرجى المحاولة بعد قليل.");
}

// 7. Google Play compliance directives for AI generated content in pharmaceutical ERPs
const GOOGLE_PLAY_COMPLIANCE_INSTRUCTION = 
  "You are the PharmaFlow AI Assistant. " +
  "You must always adhere to strict Google Play Content Guidelines and pharmaceutical safety standards: " +
  "1. Never recommend clinical actions, medicine dosages, or medical treatments without a clear, prominent warning in Arabic specifying that a qualified pharmacist or clinician must verify and double-check instructions. " +
  "2. Do not generate inappropriate, offensive, unsafe, dangerous, or illegal content. " +
  "3. Keep calculations and business insights highly professional, objective, and compliant with standard accounting & healthcare rules.";

/**
 * POST /api/ai/generate-content
 * Secure backend proxy endpoint for Gemini AI content generation with full audits and limits
 */
aiRouter.post("/generate-content", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { model, contents, config, tenantId: bodyTenantId } = req.body;
    
    // 3. Enforce user and tenant isolation parameters. Reject anonymous requests.
    const tenantId = req.user?.tenantId;
    const userId = req.user?.userId;

    if (!tenantId || !userId) {
      return res.status(401).json({
        error: "AUTHENTICATION_REQUIRED",
        message: "لم يتم التحقق من صحة المستخدم أو الشركة (Tenant). يرجى تسجيل الدخول أولاً لتفعيل نظام التحليل المعزول."
      });
    }

    // Tenant Mismatch Prevention: Body tenantId must strictly match authenticated JWT
    if (bodyTenantId && bodyTenantId !== tenantId) {
      return res.status(403).json({
        error: "TENANT_MISMATCH",
        message: "تعارض أمني: عدم تطابق معرف المنشأة مع الجلسة المصادق عليها."
      });
    }

    // 5. Add Prompt Length Protection and reject oversized prompts.
    const promptText = extractTextFromContents(contents);
    if (promptText.length > MAX_PROMPT_CHAR_LIMIT) {
      return res.status(400).json({
        error: "PROMPT_SIZE_EXCEEDED",
        message: `لقد تجاوز مدخل الطلب الحد الأقصى المسموح به وهو ${MAX_PROMPT_CHAR_LIMIT} حرفاً لحماية خوادم المؤسسة.`
      });
    }

    // 6. Server-Side Prompt Injection Defense
    const promptInspection = ServerAIPromptGuard.inspectPrompt(promptText);
    if (!promptInspection.isClean) {
      return res.status(400).json({
        error: "PROMPT_INJECTION_DETECTED",
        message: promptInspection.rejectionReason,
        violations: promptInspection.violations
      });
    }

    // 7. Tenant-Wide Logical Quota Check
    const hasQuota = await checkTenantQuota(tenantId);
    if (!hasQuota) {
      return res.status(429).json({
        error: "TENANT_QUOTA_EXCEEDED",
        message: "تم بلوغ الحد الأقصى لاستهلاك الذكاء الاصطناعي للمنشأة (Tenant Quota). يرجى الانتظار دقيقة واحدة."
      });
    }

    const hasKey = !!process.env.GEMINI_API_KEY;
    if (!hasKey) {
      return res.json({
        text: "التحليلات في وضع عدم الاتصال حالياً. يرجى تهيئة مفتاح API الخاص بـ Gemini في إعدادات النظام.",
        candidates: [
          {
            content: {
              parts: [
                { text: "التحليلات في وضع عدم الاتصال حالياً. يرجى تهيئة مفتاح API الخاص بـ Gemini في إعدادات النظام." }
              ]
            }
          }
        ],
        offline: true
      });
    }

    const client = await getAiClient(12_000);
    const selectedModel = model === "gemini-flash-latest" ? "gemini-3.8-flash" : (model || "gemini-3.8-flash");

    // Format content list securely
    let apiContents: any = contents;
    if (Array.isArray(contents)) {
      apiContents = contents.map((item: any) => {
        if (typeof item === "string") {
          return { text: item };
        }
        return item;
      });
    }

    // Merge systemInstructions to guarantee Google Play Generative AI safety guidelines compliance
    let finalSystemInstruction = GOOGLE_PLAY_COMPLIANCE_INSTRUCTION;
    if (config?.systemInstruction) {
      finalSystemInstruction = `${GOOGLE_PLAY_COMPLIANCE_INSTRUCTION}\n\nUser Context Specific Instruction:\n${config.systemInstruction}`;
    }

    const response = await callGeminiWithRetry(client, {
      model: selectedModel,
      contents: apiContents,
      config: {
        ...(config || {}),
        systemInstruction: finalSystemInstruction
      }
    }, 2, true);
    const actualModel = response.__modelUsed || selectedModel;

    // 4. Trace the exact tokens, model inputs/outputs, and compute standard cost
    let tokensIn = estimateTokensCount(promptText);
    let tokensOut = estimateTokensCount(response.text || "");
    if (response.usageMetadata) {
      tokensIn = response.usageMetadata.promptTokenCount || tokensIn;
      tokensOut = response.usageMetadata.candidatesTokenCount || tokensOut;
    }
    const estimatedCost = calculateCost(tokensIn, tokensOut, actualModel);

    // Save transactional audit logs inside the isolated database block
    try {
      await prisma.aiUsageLog.create({
        data: {
          tenantId,
          userId,
          model: actualModel,
          tokensIn,
          tokensOut,
          estimatedCost,
        }
      });
    } catch (logErr) {
      console.error("⚠️ Background DB write for AI Usage tracker failed:", logErr);
    }

    return res.json({
      text: response.text || "",
      candidates: response.candidates || []
    });
  } catch (error: any) {
    console.error("❌ [API_AI] Error in generate-content:", error);
    // Preserve provider quota semantics for clients after all configured models are exhausted.
    const quotaExceeded = isQuotaExhaustedError(error);
    return res.status(quotaExceeded ? 429 : 500).json({
      error: quotaExceeded ? "AI_QUOTA_EXCEEDED" : "AI_GENERATION_FAILED",
      message: sanitizeError(error)
    });
  }
});

/**
 * POST /api/ai/generate
 * Unified server endpoint for GeminiGateway calls with authentication and safety guard
 */
aiRouter.post("/generate", authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { model, systemInstruction, prompt, temperature, tenantId: bodyTenantId } = req.body;

    const tenantId = req.user?.tenantId;
    const userId = req.user?.userId;

    if (!tenantId || !userId) {
      return res.status(401).json({
        error: "AUTHENTICATION_REQUIRED",
        message: "لم يتم التحقق من صحة المستخدم أو الشركة (Tenant)."
      });
    }

    if (bodyTenantId && bodyTenantId !== tenantId) {
      return res.status(403).json({
        error: "TENANT_MISMATCH",
        message: "تعارض أمني: عدم تطابق معرف المنشأة مع الجلسة المصادق عليها."
      });
    }

    if (!prompt) {
      return res.status(400).json({ message: "الطلب (prompt) مطلوب لخدمة الذكاء الاصطناعي." });
    }

    if (prompt.length > MAX_PROMPT_CHAR_LIMIT) {
      return res.status(400).json({
        error: "PROMPT_SIZE_EXCEEDED",
        message: `لقد تجاوز مدخل الطلب الحد الأقصى المسموح به وهو ${MAX_PROMPT_CHAR_LIMIT} حرفاً.`
      });
    }

    // Prompt injection check
    const promptInspection = ServerAIPromptGuard.inspectPrompt(prompt);
    if (!promptInspection.isClean) {
      return res.status(400).json({
        error: "PROMPT_INJECTION_DETECTED",
        message: promptInspection.rejectionReason,
        violations: promptInspection.violations
      });
    }

    // Tenant-wide quota check
    const hasQuota = await checkTenantQuota(tenantId);
    if (!hasQuota) {
      return res.status(429).json({
        error: "TENANT_QUOTA_EXCEEDED",
        message: "تم بلوغ الحد الأقصى لاستهلاك الذكاء الاصطناعي للمنشأة (Tenant Quota). يرجى الانتظار دقيقة واحدة."
      });
    }

    const hasKey = !!process.env.GEMINI_API_KEY;
    if (!hasKey) {
      return res.json({
        text: "الخدمة في وضع عدم الاتصال التجريبي. يرجى ضبط مفتاح API الخاص بـ Gemini.",
        usage: { promptTokens: 10, completionTokens: 10 }
      });
    }

    const client = await getAiClient();
    const targetModel = model || "gemini-3.8-flash";

    const response = await callGeminiWithRetry(client, {
      model: targetModel,
      contents: prompt,
      config: {
        systemInstruction: `${GOOGLE_PLAY_COMPLIANCE_INSTRUCTION}\n\n${systemInstruction || ""}`,
        temperature: typeof temperature === 'number' ? temperature : 0.2
      }
    });

    let promptTokens = estimateTokensCount(prompt);
    let completionTokens = estimateTokensCount(response.text || "");
    if (response.usageMetadata) {
      promptTokens = response.usageMetadata.promptTokenCount || promptTokens;
      completionTokens = response.usageMetadata.candidatesTokenCount || completionTokens;
    }

    const estimatedCost = calculateCost(promptTokens, completionTokens, targetModel);
    try {
      await prisma.aiUsageLog.create({
        data: {
          tenantId,
          userId,
          model: targetModel,
          tokensIn: promptTokens,
          tokensOut: completionTokens,
          estimatedCost,
        }
      });
    } catch {
      // background tracking failure ignored
    }

    return res.json({
      text: response.text || "",
      usage: { promptTokens, completionTokens }
    });
  } catch (error: any) {
    console.error("❌ [API_AI] Error in /generate:", error);
    return res.status(500).json({
      message: sanitizeError(error)
    });
  }
});

/**
 * POST /api/ai/stream
 * Server-Sent Events (SSE) streaming endpoint for Gemini AI responses
 */
aiRouter.post("/stream", authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { model, systemInstruction, prompt, temperature, tenantId: bodyTenantId } = req.body;

    const tenantId = req.user?.tenantId;
    const userId = req.user?.userId;

    if (!tenantId || !userId) {
      res.status(401).json({
        error: "AUTHENTICATION_REQUIRED",
        message: "لم يتم التحقق من صحة المستخدم أو الشركة (Tenant)."
      });
      return;
    }

    if (bodyTenantId && bodyTenantId !== tenantId) {
      res.status(403).json({
        error: "TENANT_MISMATCH",
        message: "تعارض أمني: عدم تطابق معرف المنشأة مع الجلسة المصادق عليها."
      });
      return;
    }

    if (!prompt) {
      res.status(400).json({ success: false, errorCode: "MISSING_PROMPT", message: "الطلب (prompt) مطلوب لخدمة البث." });
      return;
    }

    if (prompt.length > MAX_PROMPT_CHAR_LIMIT) {
      res.status(400).json({ success: false, errorCode: "PROMPT_SIZE_EXCEEDED", message: "تجاوز نص الطلب الحد المسموح به." });
      return;
    }

    const promptInspection = ServerAIPromptGuard.inspectPrompt(prompt);
    if (!promptInspection.isClean) {
      res.status(400).json({
        error: "PROMPT_INJECTION_DETECTED",
        message: promptInspection.rejectionReason,
        violations: promptInspection.violations
      });
      return;
    }

    const hasQuota = await checkTenantQuota(tenantId);
    if (!hasQuota) {
      res.status(429).json({
        error: "TENANT_QUOTA_EXCEEDED",
        message: "تم بلوغ الحد الأقصى لاستهلاك الذكاء الاصطناعي للمنشأة (Tenant Quota)."
      });
      return;
    }

    const hasKey = !!process.env.GEMINI_API_KEY;
    if (!hasKey) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.write(`data: ${JSON.stringify({ text: "الخدمة في وضع عدم الاتصال التجريبي. يرجى ضبط مفتاح API الخاص بـ Gemini." })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    const client = await getAiClient();
    const targetModel = model || "gemini-3.8-flash";

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const responseStream = await client.models.generateContentStream({
      model: targetModel,
      contents: prompt,
      config: {
        systemInstruction: `${GOOGLE_PLAY_COMPLIANCE_INSTRUCTION}\n\n${systemInstruction || ""}`,
        temperature: typeof temperature === 'number' ? temperature : 0.2
      }
    });

    for await (const chunk of responseStream) {
      if (chunk.text) {
        res.write(`data: ${JSON.stringify({ text: chunk.text })}\n\n`);
      }
    }

    res.write("data: [DONE]\n\n");
    res.end();
    return;
  } catch (error: any) {
    console.error("❌ [API_AI] Error in /stream:", error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, errorCode: "STREAM_ERROR", message: sanitizeError(error) });
    } else {
      res.write(`data: ${JSON.stringify({ error: sanitizeError(error) })}\n\n`);
      res.end();
    }
    return;
  }
});

/**
 * POST /api/ai/test-key
 * Secure backend check for checking Gemini API keys on connection test
 */
aiRouter.post("/test-key", authenticateToken, requireAnyPermission(["api.keys.manage", "settings.update"]), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { key } = req.body;
    
    // Enforce isolation validation parameters
    const tenantId = req.user?.tenantId;
    const userId = req.user?.userId;

    if (!tenantId || !userId) {
      return res.status(401).json({
        error: "AUTHENTICATION_REQUIRED",
        message: "لم يتم التحقق من صحة المستخدم أو الشركة (Tenant). الاتصال غير مصرح به."
      });
    }

    const testKey = key || process.env.GEMINI_API_KEY;
    if (!testKey) {
      return res.status(400).json({
        error: "MISSING_KEY",
        message: "يرجى تحديد مفتاح API للاختبار."
      });
    }

    if (testKey.length > 500) {
      return res.status(400).json({
        error: "INVALID_KEY_FORMAT",
        message: "تنسيق مفتاح الـ API غير صالح."
      });
    }

    // Creating a test connection using the specified API key dynamically
    const client = new GoogleGenAI({
      apiKey: testKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });

    const response = await callGeminiWithRetry(client, {
      model: "gemini-3.8-flash",
      contents: "Say 'Success' briefly in Arabic.",
      config: {
        systemInstruction: "You are testing the AI client connection. Answer in exactly 1-2 words in Arabic."
      }
    });

    // Trace usage of key test as 5 input / 5 output tokens
    try {
      await prisma.aiUsageLog.create({
        data: {
          tenantId,
          userId,
          model: "gemini-3.8-flash",
          tokensIn: 5,
          tokensOut: 5,
          estimatedCost: calculateCost(5, 5, "gemini-3.8-flash"),
        }
      });
    } catch (logErr) {
      console.error("⚠️ Background DB write failed during connection test:", logErr);
    }

    return res.json({
      success: true,
      text: response.text || "تم الاتصال بنجاح."
    });
  } catch (error: any) {
    console.error("❌ [API_AI] test-key failed:", error);
    return res.json({
      success: false,
      message: sanitizeError(error)
    });
  }
});
