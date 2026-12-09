"use node";

import { getAuthUserId } from "@convex-dev/auth/server";
import { SpanKind } from "@opentelemetry/api";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction, type ActionCtx } from "./_generated/server";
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

interface ExtractedMedia {
  url: string;
  thumbnailUrl?: string;
  mediaType: "image" | "gif" | "video";
  mimeType: string;
  width?: number;
  height?: number;
}

interface ExtractedTweet {
  canonicalUrl: string;
  author?: string;
  text?: string;
  media: ExtractedMedia[];
}

function parseXUrl(rawUrl: string): { user: string; id: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^(www|mobile)\./i, "").toLowerCase();
    const allowed = new Set([
      "x.com",
      "twitter.com",
      "fxtwitter.com",
      "vxtwitter.com",
      "fixupx.com",
    ]);
    if (!allowed.has(host)) return null;

    const match = parsed.pathname.match(/^\/([^/]+)\/status\/(\d+)/i);
    if (!match) return null;
    return { user: match[1], id: match[2] };
  } catch {
    return null;
  }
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
  async (user: string, id: string): Promise<ExtractedTweet | null> => {
    const res = await tracedFetch(
      `https://api.fxtwitter.com/${user}/status/${id}`,
      {
        headers: {
          "User-Agent": "ReactionVault/1.0 (+https://reaction-vault.local)",
          Accept: "application/json",
        },
      },
    );
    if (!res.ok) return null;

    const data = (await res.json()) as {
      tweet?: {
        url?: string;
        text?: string;
        author?: { screen_name?: string; name?: string };
        media?: {
          all?: Array<{
            type?: string;
            url?: string;
            thumbnail_url?: string;
            width?: number;
            height?: number;
            format?: string;
            variants?: Array<{
              bitrate?: number;
              content_type?: string;
              url?: string;
            }>;
          }>;
        };
      };
    };

    const tweet = data.tweet;
    if (!tweet) return null;

    const media: ExtractedMedia[] = [];
    for (const item of tweet.media?.all ?? []) {
      if (item.type === "photo" && item.url) {
        media.push({
          url: item.url,
          mediaType: "image",
          mimeType: "image/jpeg",
          width: item.width,
          height: item.height,
        });
      } else if (item.type === "gif" && item.url) {
        media.push({
          url: item.url,
          thumbnailUrl: item.thumbnail_url,
          mediaType: "gif",
          mimeType: item.format || "video/mp4",
          width: item.width,
          height: item.height,
        });
      } else if (item.type === "video") {
        const mp4Variants = (item.variants ?? [])
          .filter(
            (variant) =>
              variant.content_type === "video/mp4" && Boolean(variant.url),
          )
          .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));

        // Prefer a crisp mid/high bitrate MP4 (avoid giant 4K originals when alternatives exist)
        const chosen =
          mp4Variants.find((v) => (v.bitrate ?? 0) <= 2_500_000) ??
          mp4Variants[mp4Variants.length - 1];
        const videoUrl = chosen?.url || item.url;
        if (videoUrl) {
          media.push({
            url: videoUrl,
            thumbnailUrl: item.thumbnail_url,
            mediaType: "video",
            mimeType: "video/mp4",
            width: item.width,
            height: item.height,
          });
        }
      }
    }

    return {
      canonicalUrl: tweet.url || `https://x.com/${user}/status/${id}`,
      author: tweet.author?.screen_name || user,
      text: tweet.text?.trim() || undefined,
      media,
    };
  },
);

export const fetchViaSyndication = traced(
  "importer.fetchViaSyndication",
  async (user: string, id: string): Promise<ExtractedTweet | null> => {
    const res = await tracedFetch(
      `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=x`,
      {
        headers: {
          "User-Agent": "Mozilla/5.0",
          Accept: "application/json",
        },
      },
    );
    if (!res.ok) return null;

    const data = (await res.json()) as {
      text?: string;
      user?: { screen_name?: string };
      mediaDetails?: Array<{
        type?: string;
        media_url_https?: string;
        original_info?: { width?: number; height?: number };
        video_info?: {
          variants?: Array<{
            bitrate?: number;
            content_type?: string;
            url?: string;
          }>;
        };
      }>;
    };

    const media: ExtractedMedia[] = [];
    for (const item of data.mediaDetails ?? []) {
      if (item.type === "photo" && item.media_url_https) {
        media.push({
          url: item.media_url_https,
          mediaType: "image",
          mimeType: "image/jpeg",
          width: item.original_info?.width,
          height: item.original_info?.height,
        });
      } else if (
        (item.type === "animated_gif" || item.type === "video") &&
        item.video_info?.variants
      ) {
        const mp4s = item.video_info.variants
          .filter((v) => v.content_type === "video/mp4" && Boolean(v.url))
          .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
        const best =
          mp4s.find((v) => (v.bitrate ?? 0) <= 2_500_000) ??
          mp4s[mp4s.length - 1];
        if (best?.url) {
          media.push({
            url: best.url,
            thumbnailUrl: item.media_url_https,
            mediaType: item.type === "animated_gif" ? "gif" : "video",
            mimeType: "video/mp4",
            width: item.original_info?.width,
            height: item.original_info?.height,
          });
        }
      }
    }

    return {
      canonicalUrl: `https://x.com/${data.user?.screen_name || user}/status/${id}`,
      author: data.user?.screen_name || user,
      text: data.text?.trim() || undefined,
      media,
    };
  },
);

export const downloadAndStore = traced(
  "importer.downloadAndStore",
  async (
    ctx: ActionCtx,
    url: string,
    fallbackMime: string,
  ): Promise<{ storageId: Id<"_storage">; mimeType: string; byteLength: number }> => {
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

    const bytes = await res.arrayBuffer();
    if (bytes.byteLength === 0) {
      throw new Error("Downloaded media file was empty");
    }
    if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
      throw new Error("Media file exceeds 25 MB limit");
    }

    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() || fallbackMime;
    const blob = new Blob([bytes], { type: mimeType });
    const storageId = await ctx.storage.store(blob);
    return { storageId, mimeType, byteLength: bytes.byteLength };
  },
);

async function runXImport(
  ctx: ActionCtx,
  params: {
    userId: Id<"users">;
    url: string;
    userNotes?: string;
    sfw?: boolean;
  },
) {
  const parsed = parseXUrl(params.url);
  if (!parsed) {
    throw new Error(
      "That doesn't look like a valid X / Twitter post URL (expected x.com/.../status/...).",
    );
  }

  let extractor: "fxtwitter" | "syndication" = "fxtwitter";
  let extracted = await fetchViaFxTwitter(parsed.user, parsed.id);
  if (!extracted || extracted.media.length === 0) {
    extractor = "syndication";
    extracted = await fetchViaSyndication(parsed.user, parsed.id);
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
    const stored = await downloadAndStore(ctx, item.url, item.mimeType);
    totalBytes += stored.byteLength;

    let thumbnailStorageId: Id<"_storage"> | undefined;
    if (item.thumbnailUrl) {
      try {
        const thumb = await downloadAndStore(
          ctx,
          item.thumbnailUrl,
          "image/jpeg",
        );
        thumbnailStorageId = thumb.storageId;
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
        mediaType: item.mediaType,
        mimeType: stored.mimeType,
        fileName: `${extracted.author || "x"}_${parsed.id}${extracted.media.length > 1 ? `_${i + 1}` : ""}.${ext}`,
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
  handler: async (
    ctx,
    args,
  ): Promise<{
    importedCount: number;
    reactionIds: Id<"reactions">[];
    author?: string;
  }> =>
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

        return await runXImport(ctx, {
          userId,
          url: args.url,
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
  handler: async (
    ctx,
    args,
  ): Promise<{
    importedCount: number;
    reactionIds: Id<"reactions">[];
    author?: string;
  }> =>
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
        if (parseXUrl(args.url)) {
          return await runXImport(ctx, args);
        }

        // Fallback: direct image/gif/video URL
        const stored = await downloadAndStore(ctx, args.url, "image/jpeg");
        const mime = stored.mimeType.toLowerCase();
        let mediaType: "image" | "gif" | "video";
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
