import { GoogleGenAI } from "@google/genai";

// Dynamic initialization of Google GenAI client to pick up updated keys from Secrets
let aiClient: GoogleGenAI | null = null;
let lastApiKey: string | null = null;

export function getAi(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY environment variable is required.");
  }
  if (!aiClient || lastApiKey !== apiKey) {
    lastApiKey = apiKey;
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return aiClient;
}

export interface ParsedGeminiError {
  status: number;
  code: string;
  message: string;
  isBillingOrQuota: boolean;
}

export function parseGeminiError(error: any, fallbackMessage = "Failed to complete AI request."): ParsedGeminiError {
  const rawMessage = String(error?.message || error || "");
  let extractedMsg = rawMessage;
  let numericCode = Number(error?.status || error?.code || 0);
  let apiStatus = "";

  const firstBrace = rawMessage.indexOf("{");
  const lastBrace = rawMessage.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(rawMessage.slice(firstBrace, lastBrace + 1));
      const inner = parsed?.error || parsed;
      if (typeof inner?.code === "number") numericCode = inner.code;
      if (typeof inner?.status === "string") apiStatus = inner.status;
      if (typeof inner?.message === "string" && inner.message.trim()) {
        extractedMsg = inner.message.trim();
      }
    } catch {
      // keep rawMessage
    }
  }

  const upper = `${rawMessage} ${extractedMsg} ${apiStatus}`.toUpperCase();

  if (
    numericCode === 402 ||
    upper.includes("PREPAYMENT CREDITS ARE DEPLETED") ||
    upper.includes("BILLING#PREPAY")
  ) {
    return {
      status: 402,
      code: "BILLING_CREDITS_DEPLETED",
      message:
        "The Google Cloud project linked to this workspace in Settings > Secrets has prepayment billing enabled with $0 credits remaining. To use your personal free account tier, open Settings > Secrets in AI Studio and select an API key from an unbilled personal project (or generate one at https://aistudio.google.com/app/apikey).",
      isBillingOrQuota: true,
    };
  }

  if (
    numericCode === 429 ||
    upper.includes("RESOURCE_EXHAUSTED") ||
    upper.includes("QUOTA EXCEEDED") ||
    upper.includes("RATE LIMIT")
  ) {
    return {
      status: 429,
      code: "QUOTA_EXCEEDED",
      message:
        "Gemini API rate limit reached on your personal free account tier. Please wait a few moments and try again.",
      isBillingOrQuota: true,
    };
  }

  if (
    numericCode === 401 ||
    numericCode === 403 ||
    upper.includes("PERMISSION_DENIED") ||
    upper.includes("API_KEY_INVALID") ||
    upper.includes("GEMINI_API_KEY ENVIRONMENT VARIABLE IS REQUIRED")
  ) {
    return {
      status: numericCode === 401 ? 401 : 403,
      code: "API_KEY_ERROR",
      message:
        "Gemini API authorization error. Check your connected Google AI Studio account in Settings > Secrets.",
      isBillingOrQuota: true,
    };
  }

  if (numericCode === 404 || upper.includes("NOT_FOUND")) {
    return {
      status: 404,
      code: "MODEL_NOT_FOUND",
      message: extractedMsg || "Requested Gemini model is unavailable.",
      isBillingOrQuota: false,
    };
  }

  return {
    status: numericCode >= 400 && numericCode < 600 ? numericCode : 500,
    code: apiStatus || "AI_REQUEST_FAILED",
    message: extractedMsg || fallbackMessage,
    isBillingOrQuota: false,
  };
}

// Helper to perform content generation with retry logic (e.g. exponential backoff for 503/429 errors)
export async function generateContentWithRetry(params: { model: string; contents: any; config?: any }, retries = 2, delayMs = 1000): Promise<any> {
  let currentModel = params.model;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      return await getAi().models.generateContent({
        ...params,
        model: currentModel,
      });
    } catch (error: any) {
      const parsed = parseGeminiError(error);
      if (parsed.status === 402 || parsed.code === "API_KEY_ERROR") {
        throw error;
      }

      const errorStr = String(error?.message || error).toUpperCase();
      const isTransient =
        errorStr.includes("503") ||
        errorStr.includes("UNAVAILABLE") ||
        errorStr.includes("429") ||
        errorStr.includes("HIGH DEMAND") ||
        error?.status === 503 ||
        error?.status === 429;

      if (isTransient && attempt <= retries) {
        if (attempt >= 2) {
          currentModel = "gemini-3.5-flash-lite";
        }

        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs *= 1.5;
        continue;
      }
      throw error;
    }
  }
}

// Safely extracts a clean JSON block from raw model response text, searching for outermost curly braces
export function extractJsonText(text: string): string {
  if (!text) return "{}";
  let t = text.trim();
  // Strip common markdown code block wrappings
  t = t.replace(/^```[a-zA-Z]*\s*/, "");
  t = t.replace(/\s*```$/, "");
  t = t.trim();
  
  const firstBrace = t.indexOf("{");
  const lastBrace = t.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    return t.substring(firstBrace, lastBrace + 1);
  }
  return t;
}
