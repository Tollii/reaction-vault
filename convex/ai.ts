"use node";

import { getAuthUserId } from "@convex-dev/auth/server";
import { embed, generateText, Output } from "ai";
import { v } from "convex/values";
import { z } from "zod";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction } from "./_generated/server";
import { EMBEDDING_DIMENSIONS, getAiProviderConfig } from "./aiProvider";
import { buildDescriptiveFileName } from "./naming";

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

export const indexReaction = internalAction({
  args: {
    reactionId: v.id("reactions"),
    embeddingOnly: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<void> => {
    const reaction = await ctx.runQuery(
      internal.reactions.getForIndexingInternal,
      { reactionId: args.reactionId },
    );
    if (!reaction) return;

    const provider = getAiProviderConfig();
    if (!provider) {
      await ctx.runMutation(internal.reactions.saveIndexResultInternal, {
        reactionId: args.reactionId,
        status: reaction.mediaType === "video" ? "ready" : "skipped",
        errorMessage:
          reaction.mediaType === "video"
            ? undefined
            : "Add GOOGLE_GENERATIVE_AI_API_KEY or AI_GATEWAY_API_KEY in Convex to enable AI tagging.",
      });
      return;
    }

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
          const mediaRes = await fetch(visionUrl);
          if (!mediaRes.ok) {
            throw new Error(`Failed to fetch stored media (${mediaRes.status})`);
          }
          const arrayBuffer = await mediaRes.arrayBuffer();
          const bytes = new Uint8Array(arrayBuffer);
          const mediaType = isVideoBackedGif
            ? mediaRes.headers.get("content-type")?.split(";")[0] || "image/jpeg"
            : reaction.mimeType || "image/png";

          const contextLine = reaction.sourceText
            ? `\nOriginal post caption for extra context: "${reaction.sourceText}"`
            : "";

          const { output } = await generateText({
            model: provider.visionModel,
            output: Output.object({ schema: reactionAnalysisSchema }),
            providerOptions: provider.providerOptions,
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
                    mediaType,
                    data: bytes,
                  },
                ],
              },
            ],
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
        }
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
        const result = await embed({
          model: provider.embeddingModel,
          value: searchText,
          dimensions: EMBEDDING_DIMENSIONS,
          providerOptions: provider.providerOptions,
        });
        embedding = result.embedding;
      }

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
    }
  },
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
  }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { results: [], mode: "unauthenticated" as const };

    const trimmed = args.query.trim();
    const limit = Math.min(args.limit ?? 40, 80);
    if (!trimmed) {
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

    const provider = getAiProviderConfig();
    if (provider) {
      try {
        const { embedding } = await embed({
          model: provider.embeddingModel,
          value: trimmed,
          dimensions: EMBEDDING_DIMENSIONS,
          providerOptions: provider.providerOptions,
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

    return { results: hydrated, mode };
  },
});
