import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { EmbeddingModel, LanguageModel } from "ai";

export const EMBEDDING_DIMENSIONS = 768;

export type GatewayProviderOptions = {
  gateway?: {
    byok?: Record<string, Array<{ apiKey: string }>>;
  };
};

export interface AiProviderConfig {
  visionModel: LanguageModel;
  embeddingModel: EmbeddingModel;
  providerOptions?: GatewayProviderOptions;
  providerLabel: string;
  providerName: "vercel-ai-gateway" | "google-direct";
  visionModelId: string;
  embeddingModelId: string;
  byokEnabled: boolean;
}

/**
 * Centralized Vercel AI SDK model selection.
 *
 * - When `AI_GATEWAY_API_KEY` is set, routes through Vercel AI Gateway using
 *   live "provider/model" IDs for full token, latency, and spend observability.
 *   If `GOOGLE_GENERATIVE_AI_API_KEY` (or `GEMINI_API_KEY`) is also set, it is
 *   passed via request-scoped BYOK (`providerOptions.gateway.byok.google`) so
 *   requests bill directly to your Gemini API key.
 * - Otherwise, calls Google Gemini directly through `@ai-sdk/google`.
 */
export function getAiProviderConfig(): AiProviderConfig | null {
  const gatewayKey = process.env.AI_GATEWAY_API_KEY?.trim();
  const useGateway = process.env.USE_AI_GATEWAY?.trim().toLowerCase() === "true";

  const googleKey =
    process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim();

  if (gatewayKey && useGateway) {
    const visionId =
      process.env.AI_VISION_MODEL?.trim() || "google/gemini-3.5-flash-lite";

    const embeddingId =
      process.env.AI_EMBEDDING_MODEL?.trim() || "google/gemini-embedding-001";

    const byokKey =
      process.env.AI_GATEWAY_BYOK?.trim().toLowerCase() !== "false"
        ? googleKey
        : undefined;

    const enableByok = Boolean(byokKey);

    const providerOptions: GatewayProviderOptions | undefined = byokKey
      ? {
          gateway: {
            byok: {
              google: [{ apiKey: byokKey }],
            },
          },
        }
      : undefined;

    return {
      visionModel: visionId,
      embeddingModel: embeddingId,
      providerOptions,
      providerLabel: `Vercel AI Gateway (${visionId}${enableByok ? ", Google BYOK" : ""})`,
      providerName: "vercel-ai-gateway",
      visionModelId: visionId,
      embeddingModelId: embeddingId,
      byokEnabled: enableByok,
    };
  }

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
      providerName: "google-direct",
      visionModelId: visionId,
      embeddingModelId: embeddingId,
      byokEnabled: false,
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
