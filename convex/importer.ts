"use node";

import { getAuthUserId } from "@convex-dev/auth/server";
import { SpanKind } from "@opentelemetry/api";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import {
  extractFromFxTwitterPayload,
  extractFromSyndicationPayload,
  FxTwitterResponseSchema,
  SyndicationResponseSchema,
  type ExtractedTweet,
} from "./domain/importer";
import {
  parseXPostRef,
  type MediaType,
  type XPostRef,
} from "./domain/reactions";
import { generateR2ObjectKey } from "./domain/storage";
import { getR2Config, putR2Object } from "./r2";
import {
  getActiveTraceCarrier,
  HttpStatusError,
  runActionSpan,
  setRequestContext,
  traced,
  tracedFetch,
} from "./telemetry/tracing";
import { enrich } from "./telemetry/wideEvent";

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MB safety limit

export interface ImportReactionsResult {
  readonly importedCount: number;
  readonly reactionIds: Id<"reactions">[];
  readonly author?: string;
}

interface StoredMediaDownload {
  readonly storageId?: Id<"_storage">;
  readonly r2Key?: string;
  readonly mimeType: string;
  readonly byteLength: number;
}

function safeHost(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl.trim()).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export const fetchViaFxTwitter = traced(
  "importer.fetchViaFxTwitter",
  async (ref: XPostRef): Promise<ExtractedTweet | null> => {
    const res = await tracedFetch(
      `https://api.fxtwitter.com/${ref.user}/status/${ref.postId}`,
      {
        headers: {
          "User-Agent": "ReactionVault/1.0 (+https://reaction-vault.local)",
          Accept: "application/json",
        },
      },
    );

    if (!res.ok) return null;

    const rawJson: unknown = await res.json();
    const parsed = FxTwitterResponseSchema.safeParse(rawJson);

    if (!parsed.success) {
      enrich({
        import: {
          parse_error: `fxtwitter:${parsed.error.issues[0]?.message ?? "schema_mismatch"}`,
        },
      });

      return null;
    }

    const extracted = extractFromFxTwitterPayload(parsed.data, ref);

    if (extracted && extracted.skippedMediaCount > 0) {
      enrich({
        import: { skipped_media_count: extracted.skippedMediaCount },
      });
    }

    return extracted;
  },
);

export const fetchViaSyndication = traced(
  "importer.fetchViaSyndication",
  async (ref: XPostRef): Promise<ExtractedTweet | null> => {
    const res = await tracedFetch(
      `https://cdn.syndication.twimg.com/tweet-result?id=${ref.postId}&token=x`,
      {
        headers: {
          "User-Agent": "Mozilla/5.0",
          Accept: "application/json",
        },
      },
    );

    if (!res.ok) return null;

    const rawJson: unknown = await res.json();
    const parsed = SyndicationResponseSchema.safeParse(rawJson);

    if (!parsed.success) {
      enrich({
        import: {
          parse_error: `syndication:${parsed.error.issues[0]?.message ?? "schema_mismatch"}`,
        },
      });

      return null;
    }

    const extracted = extractFromSyndicationPayload(parsed.data, ref);

    if (extracted.skippedMediaCount > 0) {
      enrich({
        import: { skipped_media_count: extracted.skippedMediaCount },
      });
    }

    return extracted;
  },
);

export const downloadAndStore = traced(
  "importer.downloadAndStore",
  async (
    ctx: ActionCtx,
    params: {
      readonly userId: Id<"users">;
      readonly url: string;
      readonly fallbackMime: string;
      readonly suffix?: string;
    },
  ): Promise<StoredMediaDownload> => {
    const res = await tracedFetch(params.url, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });

    if (!res.ok) {
      throw new HttpStatusError(
        `Failed to download media (${res.status})`,
        res.status,
      );
    }

    const contentLength = Number(res.headers.get("content-length") ?? "0");

    if (contentLength > MAX_DOWNLOAD_BYTES) {
      throw new Error("Media file exceeds 25 MB limit");
    }

    const bytes = await res.arrayBuffer();

    if (bytes.byteLength === 0) {
      throw new Error("Downloaded media file was empty");
    }

    if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
      throw new Error("Media file exceeds 25 MB limit");
    }

    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() ||
      params.fallbackMime;

    const r2Cfg = getR2Config();

    if (r2Cfg) {
      const r2Key = generateR2ObjectKey({
        prefix: r2Cfg.keyPrefix,
        userId: params.userId,
        mimeType,
        suffix: params.suffix,
      });

      await putR2Object({
        key: r2Key,
        bytes: new Uint8Array(bytes),
        mimeType,
      });
      enrich({ storage: { provider: "r2" } });

      return { r2Key, mimeType, byteLength: bytes.byteLength };
    }

    const blob = new Blob([bytes], { type: mimeType });
    const storageId = await ctx.storage.store(blob);
    enrich({ storage: { provider: "convex" } });

    return { storageId, mimeType, byteLength: bytes.byteLength };
  },
);

async function runXImport(
  ctx: ActionCtx,
  params: {
    readonly userId: Id<"users">;
    readonly postRef: XPostRef;
    readonly userNotes?: string;
    readonly sfw?: boolean;
  },
): Promise<ImportReactionsResult> {
  let extractor: "fxtwitter" | "syndication" = "fxtwitter";
  let extracted = await fetchViaFxTwitter(params.postRef);

  if (!extracted || extracted.media.length === 0) {
    extractor = "syndication";
    extracted = await fetchViaSyndication(params.postRef);
  }

  enrich({
    import: {
      source_type: "x",
      extractor,
      sfw: params.sfw ?? true,
      has_user_notes: Boolean(params.userNotes?.trim()),
    },
  });

  if (!extracted) {
    throw new Error(
      "Could not fetch that post from X. It may be private, deleted, or age-restricted.",
    );
  }

  if (extracted.media.length === 0) {
    throw new Error("That X post doesn't contain any photos, GIFs, or videos.");
  }

  const traceCarrier = getActiveTraceCarrier();
  const createdIds: Id<"reactions">[] = [];
  let totalBytes = 0;
  let thumbnailCount = 0;

  for (let i = 0; i < extracted.media.length; i++) {
    const item = extracted.media[i];

    const stored = await downloadAndStore(ctx, {
      userId: params.userId,
      url: item.url,
      fallbackMime: item.mimeType,
    });

    totalBytes += stored.byteLength;

    let thumbnailStorageId: Id<"_storage"> | undefined;
    let r2ThumbnailKey: string | undefined;

    if (item.thumbnailUrl) {
      try {
        const thumb = await downloadAndStore(ctx, {
          userId: params.userId,
          url: item.thumbnailUrl,
          fallbackMime: "image/jpeg",
          suffix: "thumb",
        });

        thumbnailStorageId = thumb.storageId;
        r2ThumbnailKey = thumb.r2Key;
        totalBytes += thumb.byteLength;
        thumbnailCount += 1;
      } catch {
        // Thumbnail is optional; proceed without it
      }
    }

    const ext =
      stored.mimeType === "image/gif"
        ? "gif"
        : stored.mimeType === "image/png"
          ? "png"
          : stored.mimeType.startsWith("video/")
            ? "mp4"
            : "jpg";

    const reactionId = await ctx.runMutation(
      internal.reactions.createInternal,
      {
        userId: params.userId,
        storageId: stored.storageId,
        thumbnailStorageId,
        r2Key: stored.r2Key,
        r2ThumbnailKey,
        mediaType: item.mediaType,
        mimeType: stored.mimeType,
        fileName: `${extracted.author || "x"}_${params.postRef.postId}${extracted.media.length > 1 ? `_${i + 1}` : ""}.${ext}`,
        width: item.width,
        height: item.height,
        sourceUrl: extracted.canonicalUrl,
        sourceAuthor: extracted.author,
        sourceText: extracted.text,
        userNotes: params.userNotes,
        sfw: params.sfw ?? true,
        traceparent: traceCarrier.traceparent,
        requestId: traceCarrier.requestId,
      },
    );

    createdIds.push(reactionId);
  }

  enrich({
    import: {
      media_found_count: extracted.media.length,
      imported_count: createdIds.length,
      thumbnail_count: thumbnailCount,
      total_bytes: totalBytes,
    },
  });

  return {
    importedCount: createdIds.length,
    reactionIds: createdIds,
    author: extracted.author,
  };
}

export const importFromXUrl = action({
  args: {
    url: v.string(),
    userNotes: v.optional(v.string()),
    sfw: v.optional(v.boolean()),
    traceparent: v.optional(v.string()),
    requestId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<ImportReactionsResult> =>
    runActionSpan(
      {
        name: "importer.importFromXUrl",
        kind: SpanKind.SERVER,
        carrier: {
          traceparent: args.traceparent,
          requestId: args.requestId,
        },
        initial: {
          "source.host": safeHost(args.url),
        },
      },
      async () => {
        const userId = await getAuthUserId(ctx);

        if (!userId) throw new Error("Not authenticated");

        setRequestContext({ "user.id": userId });

        const postRef = parseXPostRef(args.url);

        if (!postRef) {
          throw new Error(
            "That doesn't look like a valid X / Twitter post URL (expected x.com/.../status/...).",
          );
        }

        return await runXImport(ctx, {
          userId,
          postRef,
          userNotes: args.userNotes,
          sfw: args.sfw,
        });
      },
    ),
});

export const importFromUrlInternal = internalAction({
  args: {
    userId: v.id("users"),
    url: v.string(),
    userNotes: v.optional(v.string()),
    sfw: v.optional(v.boolean()),
    traceparent: v.optional(v.string()),
    requestId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<ImportReactionsResult> =>
    runActionSpan(
      {
        name: "importer.importFromUrlInternal",
        kind: SpanKind.SERVER,
        carrier: {
          traceparent: args.traceparent,
          requestId: args.requestId,
        },
        initial: {
          "user.id": args.userId,
          "source.host": safeHost(args.url),
        },
      },
      async () => {
        const postRef = parseXPostRef(args.url);

        if (postRef) {
          return await runXImport(ctx, {
            userId: args.userId,
            postRef,
            userNotes: args.userNotes,
            sfw: args.sfw,
          });
        }

        // Fallback: direct image/gif/video URL
        const stored = await downloadAndStore(ctx, {
          userId: args.userId,
          url: args.url,
          fallbackMime: "image/jpeg",
        });

        const mime = stored.mimeType.toLowerCase();
        let mediaType: MediaType;

        if (mime === "image/gif") {
          mediaType = "gif";
        } else if (mime.startsWith("video/")) {
          mediaType = "video";
        } else if (mime.startsWith("image/")) {
          mediaType = "image";
        } else {
          throw new Error(`Unsupported URL content type: ${stored.mimeType}`);
        }

        const traceCarrier = getActiveTraceCarrier();

        const reactionId = await ctx.runMutation(
          internal.reactions.createInternal,
          {
            userId: args.userId,
            storageId: stored.storageId,
            r2Key: stored.r2Key,
            mediaType,
            mimeType: stored.mimeType,
            sourceUrl: args.url,
            userNotes: args.userNotes,
            sfw: args.sfw ?? true,
            traceparent: traceCarrier.traceparent,
            requestId: traceCarrier.requestId,
          },
        );

        enrich({
          import: {
            source_type: "direct_url",
            extractor: "direct",
            media_type: mediaType,
            mime_type: stored.mimeType,
            imported_count: 1,
            total_bytes: stored.byteLength,
            sfw: args.sfw ?? true,
          },
        });

        return {
          importedCount: 1,
          reactionIds: [reactionId],
          author: undefined,
        };
      },
    ),
});
