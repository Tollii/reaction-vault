"use node";

import {
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getAuthUserId } from "@convex-dev/auth/server";
import { SpanKind } from "@opentelemetry/api";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction } from "./_generated/server";
import {
  generateR2ObjectKey,
  IMMUTABLE_CACHE_CONTROL,
  sha256Hex,
  type UploadTarget,
} from "./domain/storage";
import { extractGifFirstFrameJpeg } from "./gifThumbnailNode";
import {
  HttpStatusError,
  runActionSpan,
  setRequestContext,
  traced,
  tracedFetch,
} from "./telemetry/tracing";
import { enrich } from "./telemetry/wideEvent";

export interface R2Config {
  readonly accountId: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucketName: string;
  readonly publicUrl: string;
  readonly keyPrefix: string;
}

export function getR2Config(): R2Config | null {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const bucketName = process.env.R2_BUCKET_NAME?.trim();
  const publicUrl = process.env.R2_PUBLIC_URL?.trim();

  if (
    !accountId ||
    !accessKeyId ||
    !secretAccessKey ||
    !bucketName ||
    !publicUrl
  ) {
    return null;
  }

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    publicUrl: publicUrl.replace(/\/+$/, ""),
    keyPrefix: process.env.R2_KEY_PREFIX?.trim() || "media",
  };
}

export function isR2Configured(): boolean {
  return getR2Config() !== null;
}

function createR2Client(cfg: R2Config): S3Client {
  return new S3Client({
    region: "auto",
    endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
  });
}

export const putR2Object = traced(
  "r2.putObject",
  async (params: {
    readonly key: string;
    readonly bytes: Uint8Array;
    readonly mimeType: string;
  }): Promise<{ readonly r2Key: string; readonly bytes: number }> => {
    const cfg = getR2Config();

    if (!cfg) {
      throw new Error("Cloudflare R2 is not configured");
    }

    const client = createR2Client(cfg);

    await client.send(
      new PutObjectCommand({
        Bucket: cfg.bucketName,
        Key: params.key,
        Body: params.bytes,
        ContentType: params.mimeType,
        CacheControl: IMMUTABLE_CACHE_CONTROL,
      }),
    );

    return { r2Key: params.key, bytes: params.bytes.byteLength };
  },
);

export const verifyR2ObjectSize = traced(
  "r2.headObject",
  async (params: {
    readonly key: string;
    readonly expectedBytes: number;
  }): Promise<boolean> => {
    const cfg = getR2Config();

    if (!cfg) return false;

    const client = createR2Client(cfg);

    const head = await client.send(
      new HeadObjectCommand({
        Bucket: cfg.bucketName,
        Key: params.key,
      }),
    );

    return head.ContentLength === params.expectedBytes;
  },
);

export const deleteR2Object = traced(
  "r2.deleteObject",
  async (key: string): Promise<void> => {
    const cfg = getR2Config();

    if (!cfg) return;

    const client = createR2Client(cfg);

    await client.send(
      new DeleteObjectCommand({
        Bucket: cfg.bucketName,
        Key: key,
      }),
    );
  },
);

export const createUploadTarget = action({
  args: {
    mimeType: v.string(),
    suffix: v.optional(v.string()),
    traceparent: v.optional(v.string()),
    requestId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<UploadTarget> =>
    runActionSpan(
      {
        name: "r2.createUploadTarget",
        kind: SpanKind.SERVER,
        carrier: {
          traceparent: args.traceparent,
          requestId: args.requestId,
        },
      },
      async () => {
        const userId = await getAuthUserId(ctx);

        if (!userId) throw new Error("Not authenticated");

        setRequestContext({ "user.id": userId });

        const cfg = getR2Config();

        if (!cfg) {
          const uploadUrl = await ctx.storage.generateUploadUrl();
          enrich({ storage: { provider: "convex" } });

          return {
            provider: "convex",
            uploadUrl,
            method: "POST",
          };
        }

        const r2Key = generateR2ObjectKey({
          prefix: cfg.keyPrefix,
          userId,
          mimeType: args.mimeType,
          suffix: args.suffix,
        });

        const client = createR2Client(cfg);

        const command = new PutObjectCommand({
          Bucket: cfg.bucketName,
          Key: r2Key,
          ContentType: args.mimeType,
          CacheControl: IMMUTABLE_CACHE_CONTROL,
        });

        const uploadUrl = await getSignedUrl(client, command, {
          expiresIn: 600,
        });

        enrich({ storage: { provider: "r2" } });

        return {
          provider: "r2",
          uploadUrl,
          method: "PUT",
          r2Key,
          headers: {
            "Content-Type": args.mimeType,
            "Cache-Control": IMMUTABLE_CACHE_CONTROL,
          },
        };
      },
    ),
});

export const deleteR2ObjectsInternal = internalAction({
  args: {
    keys: v.array(v.string()),
  },
  handler: async (_ctx, args): Promise<{ readonly deleted: number }> =>
    runActionSpan(
      {
        name: "r2.deleteObjects",
        kind: SpanKind.CONSUMER,
      },
      async () => {
        if (!isR2Configured() || args.keys.length === 0) {
          enrich({ storage: { provider: "r2", deleted_count: 0 } });

          return { deleted: 0 };
        }

        let deleted = 0;

        for (const key of args.keys) {
          if (!key) continue;
          await deleteR2Object(key);
          deleted++;
        }

        enrich({ storage: { provider: "r2", deleted_count: deleted } });

        return { deleted };
      },
    ),
});

export type StoredIngestLocation =
  | {
      readonly provider: "r2";
      readonly r2Key: string;
      readonly r2ThumbnailKey?: string;
    }
  | { readonly provider: "convex"; readonly storageId: Id<"_storage"> };

export const moveTempStorageToR2Internal = internalAction({
  args: {
    userId: v.id("users"),
    storageId: v.id("_storage"),
    mimeType: v.string(),
    traceparent: v.optional(v.string()),
    requestId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<StoredIngestLocation> =>
    runActionSpan(
      {
        name: "r2.moveTempStorageToR2",
        kind: SpanKind.INTERNAL,
        carrier: {
          traceparent: args.traceparent,
          requestId: args.requestId,
        },
        initial: {
          "user.id": args.userId,
        },
      },
      async () => {
        const cfg = getR2Config();

        if (!cfg) {
          enrich({ storage: { provider: "convex" } });

          return { provider: "convex", storageId: args.storageId };
        }

        const tempUrl = await ctx.storage.getUrl(args.storageId);

        if (!tempUrl) {
          throw new Error("Temporary uploaded file not found");
        }

        const res = await tracedFetch(tempUrl);

        if (!res.ok) {
          throw new HttpStatusError(
            `Failed to read temporary upload (${res.status})`,
            res.status,
          );
        }

        const bytes = new Uint8Array(await res.arrayBuffer());

        const r2Key = generateR2ObjectKey({
          prefix: cfg.keyPrefix,
          userId: args.userId,
          mimeType: args.mimeType,
        });

        await putR2Object({ key: r2Key, bytes, mimeType: args.mimeType });

        const verified = await verifyR2ObjectSize({
          key: r2Key,
          expectedBytes: bytes.byteLength,
        });

        if (!verified) {
          throw new Error("R2 object verification failed after upload");
        }

        let r2ThumbnailKey: string | undefined;

        if (args.mimeType.toLowerCase() === "image/gif") {
          const thumbBytes = extractGifFirstFrameJpeg(bytes);

          if (thumbBytes) {
            const candidateThumbKey = generateR2ObjectKey({
              prefix: cfg.keyPrefix,
              userId: args.userId,
              mimeType: "image/jpeg",
              suffix: "thumb",
            });

            try {
              await putR2Object({
                key: candidateThumbKey,
                bytes: thumbBytes,
                mimeType: "image/jpeg",
              });
              r2ThumbnailKey = candidateThumbKey;
            } catch {
              // Thumbnail is optional: the main object is already stored, so
              // continue without it rather than failing the whole ingest.
              enrich({ storage: { thumbnail_failed: true } });

              // The PUT may have landed even though the call threw (e.g. a
              // response timeout); remove it so the key is not orphaned.
              try {
                await deleteR2Object(candidateThumbKey);
              } catch {
                // Best effort only
              }
            }
          }
        }

        await ctx.storage.delete(args.storageId);
        enrich({ storage: { provider: "r2", bytes: bytes.byteLength } });

        return { provider: "r2", r2Key, r2ThumbnailKey };
      },
    ),
});

export interface MigrateStorageBatchResult {
  readonly processed: number;
  readonly migrated: number;
  readonly skipped: number;
  readonly failed: number;
  readonly totalBytes: number;
  readonly isDone: boolean;
  readonly continueCursor: string;
}

export const migrateStorageToR2Internal = internalAction({
  args: {
    batchSize: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
    deleteOldStorage: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<MigrateStorageBatchResult> =>
    runActionSpan(
      {
        name: "r2.migrateStorageToR2",
        kind: SpanKind.CONSUMER,
      },
      async () => {
        const cfg = getR2Config();

        if (!cfg) {
          throw new Error(
            "Cloudflare R2 credentials are not configured in Convex env vars.",
          );
        }

        const batchSize = Math.min(Math.max(args.batchSize ?? 10, 1), 25);

        const page = await ctx.runQuery(
          internal.reactions.listStoragePageInternal,
          { batchSize, cursor: args.cursor ?? null },
        );

        let migrated = 0;
        let skipped = 0;
        let failed = 0;
        let totalBytes = 0;

        for (const item of page.items) {
          if (item.r2Key || !item.storageId || !item.url) {
            skipped++;
            continue;
          }

          try {
            const mediaRes = await tracedFetch(item.url);

            if (!mediaRes.ok) {
              throw new HttpStatusError(
                `Failed to fetch Convex media (${mediaRes.status})`,
                mediaRes.status,
              );
            }

            const mediaBytes = new Uint8Array(await mediaRes.arrayBuffer());

            const r2Key = generateR2ObjectKey({
              prefix: cfg.keyPrefix,
              userId: item.userId,
              mimeType: item.mimeType,
            });

            await putR2Object({
              key: r2Key,
              bytes: mediaBytes,
              mimeType: item.mimeType,
            });

            const mainVerified = await verifyR2ObjectSize({
              key: r2Key,
              expectedBytes: mediaBytes.byteLength,
            });

            if (!mainVerified) {
              throw new Error(`R2 size mismatch for ${r2Key}`);
            }

            totalBytes += mediaBytes.byteLength;

            let r2ThumbnailKey: string | undefined;

            if (item.thumbnailStorageId && item.thumbnailUrl) {
              const thumbRes = await tracedFetch(item.thumbnailUrl);

              if (thumbRes.ok) {
                const thumbMime =
                  thumbRes.headers.get("content-type")?.split(";")[0]?.trim() ||
                  "image/jpeg";

                const thumbBytes = new Uint8Array(await thumbRes.arrayBuffer());

                const candidateThumbKey = generateR2ObjectKey({
                  prefix: cfg.keyPrefix,
                  userId: item.userId,
                  mimeType: thumbMime,
                  suffix: "thumb",
                });

                await putR2Object({
                  key: candidateThumbKey,
                  bytes: thumbBytes,
                  mimeType: thumbMime,
                });

                const thumbVerified = await verifyR2ObjectSize({
                  key: candidateThumbKey,
                  expectedBytes: thumbBytes.byteLength,
                });

                if (!thumbVerified) {
                  throw new Error(`R2 size mismatch for ${candidateThumbKey}`);
                }

                r2ThumbnailKey = candidateThumbKey;
                totalBytes += thumbBytes.byteLength;
              }
            }

            await ctx.runMutation(
              internal.reactions.markMigratedToR2Internal,
              {
                reactionId: item._id,
                r2Key,
                r2ThumbnailKey,
                deleteOldStorage: args.deleteOldStorage ?? true,
              },
            );

            migrated++;
          } catch {
            failed++;
          }
        }

        enrich({
          storage: {
            provider: "r2",
            bytes: totalBytes,
            migrated_count: migrated,
            failed_count: failed,
          },
        });

        return {
          processed: page.items.length,
          migrated,
          skipped,
          failed,
          totalBytes,
          isDone: page.isDone,
          continueCursor: page.continueCursor,
        };
      },
    ),
});

export interface BackfillHashAndThumbsResult {
  readonly processed: number;
  readonly hashed: number;
  readonly thumbnailsCreated: number;
  readonly skipped: number;
  readonly failed: number;
  readonly isDone: boolean;
  readonly continueCursor: string;
}

export const backfillHashAndThumbnailsInternal = internalAction({
  args: {
    batchSize: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args): Promise<BackfillHashAndThumbsResult> =>
    runActionSpan(
      {
        name: "r2.backfillHashAndThumbnails",
        kind: SpanKind.CONSUMER,
      },
      async () => {
        const cfg = getR2Config();
        const batchSize = Math.min(Math.max(args.batchSize ?? 12, 1), 25);

        const page = await ctx.runQuery(
          internal.reactions.listBackfillPageInternal,
          { batchSize, cursor: args.cursor ?? null },
        );

        let hashed = 0;
        let thumbnailsCreated = 0;
        let skipped = 0;
        let failed = 0;

        for (const item of page.items) {
          const needsHash = !item.contentHash;

          const needsGifThumb =
            Boolean(cfg) &&
            item.mediaType === "gif" &&
            item.mimeType.toLowerCase() === "image/gif" &&
            !item.r2ThumbnailKey &&
            !item.thumbnailStorageId;

          if ((!needsHash && !needsGifThumb) || !item.url) {
            skipped++;
            continue;
          }

          try {
            const res = await tracedFetch(item.url);

            if (!res.ok) {
              throw new HttpStatusError(
                `Failed to fetch media for backfill (${res.status})`,
                res.status,
              );
            }

            const bytes = new Uint8Array(await res.arrayBuffer());
            const contentHash = needsHash ? await sha256Hex(bytes) : undefined;
            let r2ThumbnailKey: string | undefined;

            if (needsGifThumb && cfg) {
              const thumbBytes = extractGifFirstFrameJpeg(bytes);

              if (thumbBytes) {
                const candidateKey = generateR2ObjectKey({
                  prefix: cfg.keyPrefix,
                  userId: item.userId,
                  mimeType: "image/jpeg",
                  suffix: "thumb",
                });

                await putR2Object({
                  key: candidateKey,
                  bytes: thumbBytes,
                  mimeType: "image/jpeg",
                });

                const verified = await verifyR2ObjectSize({
                  key: candidateKey,
                  expectedBytes: thumbBytes.byteLength,
                });

                if (verified) {
                  r2ThumbnailKey = candidateKey;
                  thumbnailsCreated++;
                }
              }
            }

            if (contentHash) hashed++;

            if (contentHash || r2ThumbnailKey) {
              await ctx.runMutation(
                internal.reactions.saveBackfillResultInternal,
                {
                  reactionId: item._id,
                  contentHash,
                  r2ThumbnailKey,
                },
              );
            }
          } catch {
            failed++;
          }
        }

        enrich({
          storage: {
            provider: cfg ? "r2" : "convex",
            hashed_count: hashed,
            thumbnail_count: thumbnailsCreated,
            failed_count: failed,
          },
        });

        return {
          processed: page.items.length,
          hashed,
          thumbnailsCreated,
          skipped,
          failed,
          isDone: page.isDone,
          continueCursor: page.continueCursor,
        };
      },
    ),
});
