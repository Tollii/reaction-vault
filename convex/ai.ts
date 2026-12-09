"use node";

import { getAuthUserId } from "@convex-dev/auth/server";
import { SpanKind } from "@opentelemetry/api";
import { embed, generateText, Output } from "ai";
import { v } from "convex/values";
import { z } from "zod";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction } from "./_generated/server";
import {
  EMBEDDING_DIMENSIONS,
  getAiProviderConfig,
  type AiProviderConfig,
} from "./aiProvider";
import { buildDescriptiveFileName } from "./naming";
import {
  HttpStatusError,
  runActionSpan,
  setRequestContext,
  traced,
  tracedFetch,
} from "./telemetry/tracing";
import { enrich } from "./telemetry/wideEvent";

const reactionAnalysisSchema = z.object({
  shortSlug: z
    .string()
    .describe(
      "Short, descriptive 2-4 word lowercase hyphenated filename slug describing the reaction (ASCII letters, numbers, and hyphens only, e.g. 'tempura-cat', 'salty-cat-shaker', 'unimpressed-side-eye', 'crying-hamster-cave').",
    ),
  caption: z
    .string()
    .describe(
      "Concise 1-2 sentence description of what is visually happening, including character/animal/celebrity/meme template name if recognizable.",
    ),
  ocrText: z
    .string()
    .describe(
      "Exact visible text or meme caption in the image. Empty string if no text.",
    ),
  vibes: z
    .string()
    .describe(
      "Comma-separated emotions, reactions, slang, and everyday work/chat situations where someone would reply with this (8-14 short phrases, e.g. 'side eye, skeptical, unimpressed, awkward silence, passive aggressive, Friday 5pm meeting').",
    ),
  sfw: z
    .boolean()
    .describe(
      "True if safe to send in a workplace Microsoft Teams chat (no nudity, gore, severe profanity, or sexually explicit content).",
    ),
});

function composeSearchText(parts: {
  aiCaption?: string;
  aiVibes?: string;
  aiOcrText?: string;
  sourceText?: string;
  sourceAuthor?: string;
  userNotes?: string;
  fileName?: string;
}): string {
  return [
    parts.aiCaption,
    parts.aiVibes,
    parts.aiOcrText,
    parts.userNotes,
    parts.sourceText,
    parts.sourceAuthor ? `@${parts.sourceAuthor}` : undefined,
    parts.fileName,
  ]
    .filter((p): p is string => Boolean(p && p.trim()))
    .join(" · ")
    .trim();
}

export const fetchStoredMedia = traced(
  "ai.fetchStoredMedia",
  async (
    visionUrl: string,
    fallbackMimeType: string,
    isVideoBackedGif: boolean,
  ): Promise<{ bytes: Uint8Array; mediaType: string }> => {
    const mediaRes = await tracedFetch(visionUrl);
    if (!mediaRes.ok) {
      throw new HttpStatusError(
        `Failed to fetch stored media (${mediaRes.status})`,
        mediaRes.status,
      );
    }
    const arrayBuffer = await mediaRes.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    const mediaType = isVideoBackedGif
      ? mediaRes.headers.get("content-type")?.split(";")[0] || "image/jpeg"
      : fallbackMimeType || "image/png";
    return { bytes, mediaType };
  },
);

export const analyzeReactionMedia = traced(
  "ai.analyzeReactionMedia",
  async (params: {
    provider: AiProviderConfig;
    bytes: Uint8Array;
    mediaType: string;
    sourceText?: string;
  }) => {
    const contextLine = params.sourceText
      ? `\nOriginal post caption for extra context: "${params.sourceText}"`
      : "";

    const { output, usage } = await generateText({
      model: params.provider.visionModel,
      output: Output.object({ schema: reactionAnalysisSchema }),
      providerOptions: params.provider.providerOptions,
      experimental_telemetry: {
        isEnabled: true,
        functionId: "reactions.analyzeMedia",
        recordInputs: false,
        recordOutputs: false,
      },
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text:
                "Analyze this reaction image or meme for a personal reaction search library. " +
                "Focus on why someone would reply with it in chat (Teams, X, iMessage) and include meme template names, facial expressions, text in the image, and colloquial vibes." +
                contextLine,
            },
            {
              type: "file",
              mediaType: params.mediaType,
              data: params.bytes,
            },
          ],
        },
      ],
    });

    if (usage) {
      enrich({
        ai: {
          usage: {
            input_tokens: usage.inputTokens,
            output_tokens: usage.outputTokens,
            total_tokens: usage.totalTokens,
          },
        },
      });
    }

    return output;
  },
);

export const embedSearchText = traced(
  "ai.embedSearchText",
  async (params: {
    provider: AiProviderConfig;
    value: string;
    functionId: string;
  }): Promise<number[]> => {
    const result = await embed({
      model: params.provider.embeddingModel,
      value: params.value,
      dimensions: EMBEDDING_DIMENSIONS,
      providerOptions: params.provider.providerOptions,
      experimental_telemetry: {
        isEnabled: true,
        functionId: params.functionId,
        recordInputs: false,
        recordOutputs: false,
      },
    });
    if (result.usage) {
      enrich({
        ai: {
          embedding_tokens: result.usage.tokens,
        },
      });
    }
    return result.embedding;
  },
);

export const indexReaction = internalAction({
  args: {
    reactionId: v.id("reactions"),
    embeddingOnly: v.optional(v.boolean()),
    traceparent: v.optional(v.string()),
    requestId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<void> =>
    runActionSpan(
      {
        name: "ai.indexReaction",
        kind: SpanKind.CONSUMER,
        carrier: {
          traceparent: args.traceparent,
          requestId: args.requestId,
        },
        initial: {
          "reaction.id": args.reactionId,
        },
      },
      async () => {
        const reaction = await ctx.runQuery(
          internal.reactions.getForIndexingInternal,
          { reactionId: args.reactionId },
        );
        if (!reaction) {
          enrich({ reaction: { found: false } });
          return;
        }

        setRequestContext({
          "user.id": reaction.userId,
          "reaction.id": args.reactionId,
        });

        enrich({
          reaction: {
            found: true,
            media_type: reaction.mediaType,
            mime_type: reaction.mimeType,
            has_source_text: Boolean(reaction.sourceText),
            has_user_notes: Boolean(reaction.userNotes),
          },
          ai: {
            embedding_only: Boolean(args.embeddingOnly),
          },
        });

        const provider = getAiProviderConfig();
        if (!provider) {
          const finalStatus =
            reaction.mediaType === "video" ? "ready" : "skipped";
          enrich({ ai: { configured: false, status: finalStatus } });
          await ctx.runMutation(internal.reactions.saveIndexResultInternal, {
            reactionId: args.reactionId,
            status: finalStatus,
            errorMessage:
              reaction.mediaType === "video"
                ? undefined
                : "Add GOOGLE_GENERATIVE_AI_API_KEY or AI_GATEWAY_API_KEY in Convex to enable AI tagging.",
          });
          return;
        }

        enrich({
          ai: {
            configured: true,
            provider: provider.providerName,
            byok: provider.byokEnabled,
            vision_model: provider.visionModelId,
            embedding_model: provider.embeddingModelId,
          },
          feature_flags: {
            ai_gateway: provider.providerName === "vercel-ai-gateway",
            ai_gateway_byok: provider.byokEnabled,
          },
        });

        try {
          let aiCaption = reaction.aiCaption;
          let aiOcrText = reaction.aiOcrText;
          let aiVibes = reaction.aiVibes;
          let sfw = reaction.sfw;
          let fileName = reaction.fileName;

          const shouldRunVision =
            !args.embeddingOnly && reaction.mediaType !== "video";

          if (shouldRunVision) {
            // For X GIFs stored as MP4, prefer the JPEG thumbnail so any vision provider works.
            const isVideoBackedGif = reaction.mimeType.startsWith("video/");
            const visionUrl = isVideoBackedGif
              ? reaction.thumbnailUrl
              : reaction.url;

            if (visionUrl) {
              const { bytes, mediaType } = await fetchStoredMedia(
                visionUrl,
                reaction.mimeType,
                isVideoBackedGif,
              );

              enrich({
                media: {
                  bytes: bytes.byteLength,
                  video_backed_gif: isVideoBackedGif,
                },
                ai: { vision_ran: true },
              });

              const output = await analyzeReactionMedia({
                provider,
                bytes,
                mediaType,
                sourceText: reaction.sourceText,
              });

              aiCaption = output.caption.trim();
              aiOcrText = output.ocrText.trim() || undefined;
              aiVibes = output.vibes.trim();
              sfw = output.sfw;
              fileName = buildDescriptiveFileName({
                baseText: output.shortSlug || aiCaption,
                mimeType: reaction.mimeType,
                mediaType: reaction.mediaType,
                fallbackFileName: reaction.fileName,
              });

              enrich({
                reaction: { sfw },
                ai: {
                  ocr_detected: Boolean(aiOcrText),
                  vibe_count: aiVibes
                    ? aiVibes.split(",").filter((s) => s.trim()).length
                    : 0,
                },
              });
            }
          } else {
            enrich({ ai: { vision_ran: false } });
          }

          const searchText = composeSearchText({
            aiCaption,
            aiVibes,
            aiOcrText,
            sourceText: reaction.sourceText,
            sourceAuthor: reaction.sourceAuthor,
            userNotes: reaction.userNotes,
            fileName,
          });

          let embedding: number[] | undefined;
          if (searchText.trim().length > 0) {
            embedding = await embedSearchText({
              provider,
              value: searchText,
              functionId: "reactions.embedIndex",
            });
          }

          enrich({
            ai: {
              embedded: Boolean(embedding),
              status: "ready",
            },
          });

          await ctx.runMutation(internal.reactions.saveIndexResultInternal, {
            reactionId: args.reactionId,
            fileName,
            aiCaption,
            aiOcrText,
            aiVibes,
            sfw,
            searchText: searchText || reaction.mediaType,
            embedding,
            status: "ready",
            errorMessage: undefined,
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "AI indexing failed";
          await ctx.runMutation(internal.reactions.saveIndexResultInternal, {
            reactionId: args.reactionId,
            status: "failed",
            errorMessage: message.slice(0, 240),
          });
          throw error;
        }
      },
    ),
});

export const semanticSearch = action({
  args: {
    query: v.string(),
    mediaType: v.optional(
      v.union(v.literal("image"), v.literal("gif"), v.literal("video")),
    ),
    sfwOnly: v.optional(v.boolean()),
    favoritesOnly: v.optional(v.boolean()),
    limit: v.optional(v.number()),
    traceparent: v.optional(v.string()),
    requestId: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    results: Array<{
      _id: Id<"reactions">;
      _creationTime: number;
      userId: Id<"users">;
      storageId: Id<"_storage">;
      thumbnailStorageId?: Id<"_storage">;
      mediaType: "image" | "gif" | "video";
      mimeType: string;
      fileName?: string;
      width?: number;
      height?: number;
      sourceUrl?: string;
      sourceAuthor?: string;
      sourceText?: string;
      aiCaption?: string;
      aiVibes?: string;
      aiOcrText?: string;
      userNotes?: string;
      searchText: string;
      sfw: boolean;
      favorite: boolean;
      useCount: number;
      lastUsedAt?: number;
      status: "indexing" | "ready" | "skipped" | "failed";
      errorMessage?: string;
      url: string | null;
      thumbnailUrl: string | null;
    }>;
    mode: "hybrid" | "keyword" | "empty" | "unauthenticated";
  }> =>
    runActionSpan(
      {
        name: "ai.semanticSearch",
        kind: SpanKind.SERVER,
        carrier: {
          traceparent: args.traceparent,
          requestId: args.requestId,
        },
      },
      async () => {
        const userId = await getAuthUserId(ctx);
        if (!userId) {
          enrich({ search: { mode: "unauthenticated", result_count: 0 } });
          return { results: [], mode: "unauthenticated" as const };
        }
        setRequestContext({ "user.id": userId });

        const trimmed = args.query.trim();
        const limit = Math.min(args.limit ?? 40, 80);
        enrich({
          search: {
            query_length: trimmed.length,
            limit,
            filters: {
              sfw_only: Boolean(args.sfwOnly),
              favorites_only: Boolean(args.favoritesOnly),
              media_type: args.mediaType ?? "all",
            },
          },
        });
        if (!trimmed) {
          enrich({ search: { mode: "empty", result_count: 0 } });
          return { results: [], mode: "empty" as const };
        }

        const textIds: Id<"reactions">[] = await ctx.runQuery(
          internal.reactions.textSearchInternal,
          {
            userId,
            query: trimmed,
            mediaType: args.mediaType,
            sfwOnly: args.sfwOnly,
            favoritesOnly: args.favoritesOnly,
            limit,
          },
        );

        let vectorHits: Array<{ _id: Id<"reactions">; _score: number }> = [];
        let mode: "hybrid" | "keyword" = "keyword";
        let vectorDegraded = false;

        const provider = getAiProviderConfig();
        if (provider) {
          enrich({
            ai: {
              provider: provider.providerName,
              byok: provider.byokEnabled,
              embedding_model: provider.embeddingModelId,
            },
            feature_flags: {
              ai_gateway: provider.providerName === "vercel-ai-gateway",
              ai_gateway_byok: provider.byokEnabled,
            },
          });
          try {
            const embedding = await embedSearchText({
              provider,
              value: trimmed,
              functionId: "reactions.embedQuery",
            });
            vectorHits = await ctx.vectorSearch("reactions", "by_embedding", {
              vector: embedding,
              limit: Math.min(limit * 2, 64),
              filter: (q) => q.eq("userId", userId),
            });
            mode = "hybrid";
          } catch {
            // Gracefully degrade to keyword search if embedding request fails
            mode = "keyword";
            vectorDegraded = true;
          }
        }

        // Reciprocal Rank Fusion (RRF) merges semantic similarity & exact keyword hits
        const scores = new Map<Id<"reactions">, number>();
        const RRF_K = 40;

        vectorHits.forEach((hit, idx) => {
          // Ignore very weak unrelated vector matches when no keyword hit exists
          if (hit._score < 0.35 && textIds.length > 0) return;
          if (hit._score < 0.25) return;
          const rrf = 1.2 / (RRF_K + idx + 1) + hit._score * 0.04;
          scores.set(hit._id, (scores.get(hit._id) ?? 0) + rrf);
        });

        textIds.forEach((id, idx) => {
          const rrf = 1.0 / (RRF_K + idx + 1);
          scores.set(id, (scores.get(id) ?? 0) + rrf);
        });

        const rankedIds = Array.from(scores.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, limit)
          .map(([id]) => id);

        if (rankedIds.length === 0) {
          enrich({
            search: {
              mode,
              text_hit_count: textIds.length,
              vector_hit_count: vectorHits.length,
              result_count: 0,
              vector_degraded: vectorDegraded,
            },
          });
          return { results: [], mode };
        }

        const hydrated = await ctx.runQuery(
          internal.reactions.getHydratedByIdsInternal,
          {
            userId,
            ids: rankedIds,
            mediaType: args.mediaType,
            sfwOnly: args.sfwOnly,
            favoritesOnly: args.favoritesOnly,
          },
        );

        enrich({
          search: {
            mode,
            text_hit_count: textIds.length,
            vector_hit_count: vectorHits.length,
            result_count: hydrated.length,
            vector_degraded: vectorDegraded,
          },
        });

        return { results: hydrated, mode };
      },
    ),
});
