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
import { generateR2ObjectKey, sha256Hex } from "./domain/storage";
import { extractGifFirstFrameJpeg } from "./gifThumbnailNode";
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
  readonly duplicateCount: number;
  readonly reactionIds: Id<"reactions">[];
  readonly author?: string;
}

interface DownloadedMedia {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly contentHash: string;
}

interface StoredMediaLocation {
  readonly storageId?: Id<"_storage">;
  readonly r2Key?: string;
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

export const downloadMediaBytes = traced(
  "importer.downloadMediaBytes",
  async (url: string, fallbackMime: string): Promise<DownloadedMedia> => {
    const res = await tracedFetch(url, {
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

    const arrayBuffer = await res.arrayBuffer();

    if (arrayBuffer.byteLength === 0) {
      throw new Error("Downloaded media file was empty");
    }

    if (arrayBuffer.byteLength > MAX_DOWNLOAD_BYTES) {
      throw new Error("Media file exceeds 25 MB limit");
    }

    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() || fallbackMime;

    const bytes = new Uint8Array(arrayBuffer);
    const contentHash = await sha256Hex(bytes);

    return { bytes, mimeType, contentHash };
  },
);

export const storeDownloadedBytes = traced(
  "importer.storeDownloadedBytes",
  async (
    ctx: ActionCtx,
    params: {
      readonly userId: Id<"users">;
      readonly bytes: Uint8Array;
      readonly mimeType: string;
      readonly suffix?: string;
    },
  ): Promise<StoredMediaLocation> => {
    const r2Cfg = getR2Config();

    if (r2Cfg) {
      const r2Key = generateR2ObjectKey({
        prefix: r2Cfg.keyPrefix,
        userId: params.userId,
        mimeType: params.mimeType,
        suffix: params.suffix,
      });

      await putR2Object({
        key: r2Key,
        bytes: params.bytes,
        mimeType: params.mimeType,
      });
      enrich({ storage: { provider: "r2" } });

      return { r2Key };
    }

    const copy = new ArrayBuffer(params.bytes.byteLength);
    new Uint8Array(copy).set(params.bytes);
    const blob = new Blob([copy], { type: params.mimeType });
    const storageId = await ctx.storage.store(blob);
    enrich({ storage: { provider: "convex" } });

    return { storageId };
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
  let duplicateCount = 0;
  let totalBytes = 0;
  let thumbnailCount = 0;

  for (let i = 0; i < extracted.media.length; i++) {
    const item = extracted.media[i];
    const downloaded = await downloadMediaBytes(item.url, item.mimeType);

    const existingId = await ctx.runQuery(
      internal.reactions.findByContentHashInternal,
      {
        userId: params.userId,
        contentHash: downloaded.contentHash,
      },
    );

    if (existingId) {
      duplicateCount++;
      continue;
    }

    const stored = await storeDownloadedBytes(ctx, {
      userId: params.userId,
      bytes: downloaded.bytes,
      mimeType: downloaded.mimeType,
    });

    // Per-item tallies are only added to the totals once createInternal
    // confirms the item was saved (it can still reject a racing duplicate).
    let itemBytes = downloaded.bytes.byteLength;
    let itemThumbnails = 0;

    let thumbnailStorageId: Id<"_storage"> | undefined;
    let r2ThumbnailKey: string | undefined;

    if (item.thumbnailUrl) {
      try {
        const thumbData = await downloadMediaBytes(
          item.thumbnailUrl,
          "image/jpeg",
        );

        const thumbStored = await storeDownloadedBytes(ctx, {
          userId: params.userId,
          bytes: thumbData.bytes,
          mimeType: thumbData.mimeType,
          suffix: "thumb",
        });

        thumbnailStorageId = thumbStored.storageId;
        r2ThumbnailKey = thumbStored.r2Key;
        itemBytes += thumbData.bytes.byteLength;
        itemThumbnails += 1;
      } catch {
        // Thumbnail is optional; proceed without it
      }
    } else if (downloaded.mimeType.toLowerCase() === "image/gif") {
      const thumbBytes = extractGifFirstFrameJpeg(downloaded.bytes);

      if (thumbBytes) {
        try {
          const thumbStored = await storeDownloadedBytes(ctx, {
            userId: params.userId,
            bytes: thumbBytes,
            mimeType: "image/jpeg",
            suffix: "thumb",
          });

          thumbnailStorageId = thumbStored.storageId;
          r2ThumbnailKey = thumbStored.r2Key;
          itemBytes += thumbBytes.byteLength;
          itemThumbnails += 1;
        } catch {
          // Thumbnail is optional; proceed without it
        }
      }
    }

    const ext =
      downloaded.mimeType === "image/gif"
        ? "gif"
        : downloaded.mimeType === "image/png"
          ? "png"
          : downloaded.mimeType.startsWith("video/")
            ? "mp4"
            : "jpg";

    const created = await ctx.runMutation(
      internal.reactions.createInternal,
      {
        userId: params.userId,
        storageId: stored.storageId,
        thumbnailStorageId,
        r2Key: stored.r2Key,
        r2ThumbnailKey,
        contentHash: downloaded.contentHash,
        mediaType: item.mediaType,
        mimeType: downloaded.mimeType,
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

    if (created.kind === "duplicate") {
      duplicateCount++;
    } else {
      createdIds.push(created.id);
      totalBytes += itemBytes;
      thumbnailCount += itemThumbnails;
    }
  }

  enrich({
    import: {
      media_found_count: extracted.media.length,
      imported_count: createdIds.length,
      duplicate_count: duplicateCount,
      thumbnail_count: thumbnailCount,
      total_bytes: totalBytes,
    },
  });

  return {
    importedCount: createdIds.length,
    duplicateCount,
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
        const downloaded = await downloadMediaBytes(args.url, "image/jpeg");
        const mime = downloaded.mimeType.toLowerCase();
        let mediaType: MediaType;

        if (mime === "image/gif") {
          mediaType = "gif";
        } else if (mime.startsWith("video/")) {
          mediaType = "video";
        } else if (mime.startsWith("image/")) {
          mediaType = "image";
        } else {
          throw new Error(
            `Unsupported URL content type: ${downloaded.mimeType}`,
          );
        }

        const existingId = await ctx.runQuery(
          internal.reactions.findByContentHashInternal,
          {
            userId: args.userId,
            contentHash: downloaded.contentHash,
          },
        );

        if (existingId) {
          enrich({
            import: {
              source_type: "direct_url",
              extractor: "direct",
              media_type: mediaType,
              mime_type: downloaded.mimeType,
              imported_count: 0,
              duplicate_count: 1,
              sfw: args.sfw ?? true,
            },
          });

          return {
            importedCount: 0,
            duplicateCount: 1,
            reactionIds: [],
            author: undefined,
          };
        }

        const stored = await storeDownloadedBytes(ctx, {
          userId: args.userId,
          bytes: downloaded.bytes,
          mimeType: downloaded.mimeType,
        });

        let thumbnailStorageId: Id<"_storage"> | undefined;
        let r2ThumbnailKey: string | undefined;

        if (mime === "image/gif") {
          const thumbBytes = extractGifFirstFrameJpeg(downloaded.bytes);

          if (thumbBytes) {
            try {
              const thumbStored = await storeDownloadedBytes(ctx, {
                userId: args.userId,
                bytes: thumbBytes,
                mimeType: "image/jpeg",
                suffix: "thumb",
              });

              thumbnailStorageId = thumbStored.storageId;
              r2ThumbnailKey = thumbStored.r2Key;
            } catch {
              // Thumbnail is optional
            }
          }
        }

        const traceCarrier = getActiveTraceCarrier();

        const created = await ctx.runMutation(
          internal.reactions.createInternal,
          {
            userId: args.userId,
            storageId: stored.storageId,
            thumbnailStorageId,
            r2Key: stored.r2Key,
            r2ThumbnailKey,
            contentHash: downloaded.contentHash,
            mediaType,
            mimeType: downloaded.mimeType,
            sourceUrl: args.url,
            userNotes: args.userNotes,
            sfw: args.sfw ?? true,
            traceparent: traceCarrier.traceparent,
            requestId: traceCarrier.requestId,
          },
        );

        const isDuplicate = created.kind === "duplicate";

        enrich({
          import: {
            source_type: "direct_url",
            extractor: "direct",
            media_type: mediaType,
            mime_type: downloaded.mimeType,
            imported_count: isDuplicate ? 0 : 1,
            duplicate_count: isDuplicate ? 1 : 0,
            total_bytes: isDuplicate ? 0 : downloaded.bytes.byteLength,
            sfw: args.sfw ?? true,
          },
        });

        return {
          importedCount: isDuplicate ? 0 : 1,
          duplicateCount: isDuplicate ? 1 : 0,
          reactionIds: isDuplicate ? [] : [created.id],
          author: undefined,
        };
      },
    ),
});
