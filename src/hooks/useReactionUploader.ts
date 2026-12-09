import { useAction, useConvex, useMutation } from "convex/react";
import { useCallback, useState } from "react";
import { z } from "zod";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { sha256Hex } from "../../convex/domain/storage";
import { generateGifThumbnail } from "../lib/gifThumbnail";
import { detectMediaType, type MediaType } from "../lib/media";
import { runClientActionSpan } from "../telemetry/tracing";
import { enrichClient } from "../telemetry/wideEvent";

export interface UploadProgress {
  readonly total: number;
  readonly completed: number;
  readonly skipped: number;
}

export interface UploadBatchResult {
  readonly uploaded: number;
  readonly duplicates: number;
  readonly skipped: number;
}

interface PreparedUploadFile {
  readonly file: File;
  readonly mediaType: MediaType;
  readonly mimeType: string;
  readonly contentHash: string;
}

const UploadStorageResponseSchema = z.object({
  storageId: z.string().min(1),
});

function brandStorageId(rawId: string): Id<"_storage"> {
  // SAFETY: rawId was validated non-empty by UploadStorageResponseSchema from Convex's upload POST endpoint.
  return rawId as Id<"_storage">;
}

export function useReactionUploader() {
  const convex = useConvex();
  const createUploadTarget = useAction(api.r2.createUploadTarget);
  const createFromUpload = useMutation(api.reactions.createFromUpload);
  const [progress, setProgress] = useState<UploadProgress | null>(null);

  const uploadFiles = useCallback(
    async (
      files: File[],
      options?: { readonly userNotes?: string; readonly sfw?: boolean },
    ): Promise<UploadBatchResult> => {
      const validFiles: Array<{ readonly file: File; readonly mediaType: MediaType }> = [];

      for (const file of files) {
        if (file.size === 0) continue;
        const mediaType = detectMediaType(file);

        if (mediaType !== null) {
          validFiles.push({ file, mediaType });
        }
      }

      const skipped = files.length - validFiles.length;

      if (validFiles.length === 0) {
        return { uploaded: 0, duplicates: 0, skipped };
      }

      return runClientActionSpan(
        { name: "ui.uploadReactions" },
        async (scope) => {
          const totalBytes = validFiles.reduce(
            (acc, entry) => acc + entry.file.size,
            0,
          );

          enrichClient(
            {
              upload: {
                file_count: validFiles.length,
                skipped_count: skipped,
                total_bytes: totalBytes,
                sfw: options?.sfw ?? true,
                has_notes: Boolean(options?.userNotes?.trim()),
              },
            },
            scope.context,
          );
          setProgress({ total: validFiles.length, completed: 0, skipped });

          // Hash files locally so duplicates are caught before touching R2 or AI
          const seenBatchHashes = new Set<string>();
          const candidates: PreparedUploadFile[] = [];
          let duplicates = 0;

          for (const { file, mediaType } of validFiles) {
            const mimeType =
              file.type ||
              (mediaType === "gif"
                ? "image/gif"
                : mediaType === "video"
                  ? "video/mp4"
                  : "image/png");

            const contentHash = await sha256Hex(await file.arrayBuffer());

            if (seenBatchHashes.has(contentHash)) {
              duplicates++;
              setProgress((prev) =>
                prev ? { ...prev, completed: prev.completed + 1 } : null,
              );
              continue;
            }

            seenBatchHashes.add(contentHash);
            candidates.push({ file, mediaType, mimeType, contentHash });
          }

          const existingMatches =
            candidates.length > 0
              ? await convex.query(api.reactions.findByContentHashes, {
                  hashes: candidates.map((c) => c.contentHash),
                })
              : [];

          const existingHashes = new Set<string>();

          for (const match of existingMatches) {
            existingHashes.add(match.contentHash);
          }

          const toUpload: PreparedUploadFile[] = [];

          for (const candidate of candidates) {
            if (existingHashes.has(candidate.contentHash)) {
              duplicates++;
              setProgress((prev) =>
                prev ? { ...prev, completed: prev.completed + 1 } : null,
              );
            } else {
              toUpload.push(candidate);
            }
          }

          const uploadBlob = async (
            blob: Blob,
            mimeType: string,
            suffix?: string,
          ): Promise<{
            readonly storageId?: Id<"_storage">;
            readonly r2Key?: string;
          }> => {
            const target = await createUploadTarget({
              mimeType,
              suffix,
              traceparent: scope.carrier.traceparent,
              requestId: scope.carrier.requestId,
            });

            if (target.provider === "r2") {
              const res = await scope.fetch(target.uploadUrl, {
                method: "PUT",
                headers: target.headers,
                body: blob,
              });

              if (!res.ok) throw new Error(`Upload failed (${res.status})`);

              return { r2Key: target.r2Key };
            }

            const res = await scope.fetch(target.uploadUrl, {
              method: "POST",
              headers: { "Content-Type": mimeType },
              body: blob,
            });

            if (!res.ok) throw new Error(`Upload failed (${res.status})`);

            const parsedUpload = UploadStorageResponseSchema.parse(
              await res.json(),
            );

            return { storageId: brandStorageId(parsedUpload.storageId) };
          };

          let uploaded = 0;
          const concurrency = 4;
          let cursor = 0;

          const worker = async () => {
            while (cursor < toUpload.length) {
              const idx = cursor++;
              const item = toUpload[idx];

              try {
                const thumbPromise =
                  item.mediaType === "gif" && item.mimeType === "image/gif"
                    ? generateGifThumbnail(item.file).then((thumb) =>
                        thumb
                          ? uploadBlob(thumb.blob, thumb.mimeType, "thumb").catch(
                              () => null,
                            )
                          : null,
                      )
                    : Promise.resolve(null);

                const [mainStored, thumbStored] = await Promise.all([
                  uploadBlob(item.file, item.mimeType),
                  thumbPromise,
                ]);

                const outcome = await createFromUpload({
                  storageId: mainStored.storageId,
                  thumbnailStorageId: thumbStored?.storageId,
                  r2Key: mainStored.r2Key,
                  r2ThumbnailKey: thumbStored?.r2Key,
                  contentHash: item.contentHash,
                  mediaType: item.mediaType,
                  mimeType: item.mimeType,
                  fileName: item.file.name,
                  userNotes: options?.userNotes,
                  sfw: options?.sfw ?? true,
                  traceparent: scope.carrier.traceparent,
                  requestId: scope.carrier.requestId,
                });

                if (outcome.kind === "duplicate") {
                  duplicates++;
                } else {
                  uploaded++;
                }
              } finally {
                setProgress((prev) =>
                  prev ? { ...prev, completed: prev.completed + 1 } : null,
                );
              }
            }
          };

          await Promise.all(
            Array.from(
              { length: Math.min(concurrency, toUpload.length) },
              () => worker(),
            ),
          );

          setProgress(null);
          enrichClient(
            {
              upload: {
                uploaded_count: uploaded,
                duplicate_count: duplicates,
              },
            },
            scope.context,
          );

          return { uploaded, duplicates, skipped };
        },
      );
    },
    [convex, createFromUpload, createUploadTarget],
  );

  return { uploadFiles, progress };
}
