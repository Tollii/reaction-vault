import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { EmbeddingModel, LanguageModel } from "ai";

export const EMBEDDING_DIMENSIONS = 768;

export interface AiProviderConfig {
  visionModel: LanguageModel;
  embeddingModel: EmbeddingModel;
  providerLabel: string;
}

/**
 * Centralized Vercel AI SDK model selection.
 *
 * Swap providers in one place:
 * - Set `AI_GATEWAY_API_KEY` to route through Vercel AI Gateway with any
 *   "provider/model" ID (e.g., AI_VISION_MODEL="google/gemini-2.5-flash" or
 *   "openai/gpt-4.1-mini", AI_EMBEDDING_MODEL="google/gemini-embedding-001").
 * - Or set `GOOGLE_GENERATIVE_AI_API_KEY` (or `GEMINI_API_KEY`) to call Gemini
 *   directly through `@ai-sdk/google`.
 */
export function getAiProviderConfig(): AiProviderConfig | null {
  const gatewayKey = process.env.AI_GATEWAY_API_KEY?.trim();
  if (gatewayKey) {
    const visionId =
      process.env.AI_VISION_MODEL?.trim() || "google/gemini-3.5-flash-lite";
    const embeddingId =
      process.env.AI_EMBEDDING_MODEL?.trim() || "google/gemini-embedding-001";
    return {
      visionModel: visionId,
      embeddingModel: embeddingId,
      providerLabel: `Vercel AI Gateway (${visionId})`,
    };
  }

  const googleKey =
    process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim();
  if (googleKey) {
    const google = createGoogleGenerativeAI({ apiKey: googleKey });
    const visionId =
      process.env.AI_VISION_MODEL?.trim() || "gemini-3.5-flash-lite";
    const embeddingId =
      process.env.AI_EMBEDDING_MODEL?.trim() || "gemini-embedding-001";
    return {
      visionModel: google(visionId),
      embeddingModel: google.embeddingModel(embeddingId),
      providerLabel: `Google Gemini (${visionId})`,
    };
  }

  return null;
}

export function isAiConfigured(): boolean {
  return Boolean(
    process.env.AI_GATEWAY_API_KEY?.trim() ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
      process.env.GEMINI_API_KEY?.trim(),
  );
}
