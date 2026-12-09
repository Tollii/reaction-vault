import { useAction, useMutation } from "convex/react";
import { useCallback, useState } from "react";
import { z } from "zod";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { detectMediaType } from "../lib/media";
import { runClientActionSpan } from "../telemetry/tracing";
import { enrichClient } from "../telemetry/wideEvent";

export interface UploadProgress {
  readonly total: number;
  readonly completed: number;
  readonly skipped: number;
}

export interface UploadBatchResult {
  readonly uploaded: number;
  readonly skipped: number;
}

const UploadStorageResponseSchema = z.object({
  storageId: z.string().min(1),
});

function brandStorageId(rawId: string): Id<"_storage"> {
  // SAFETY: rawId was validated non-empty by UploadStorageResponseSchema from Convex's upload POST endpoint.
  return rawId as Id<"_storage">;
}

export function useReactionUploader() {
  const createUploadTarget = useAction(api.r2.createUploadTarget);
  const createFromUpload = useMutation(api.reactions.createFromUpload);
  const [progress, setProgress] = useState<UploadProgress | null>(null);

  const uploadFiles = useCallback(
    async (
      files: File[],
      options?: { readonly userNotes?: string; readonly sfw?: boolean },
    ): Promise<UploadBatchResult> => {
      const validFiles = files.filter((file) => {
        if (file.size === 0) return false;

        return detectMediaType(file) !== null;
      });

      const skipped = files.length - validFiles.length;

      if (validFiles.length === 0) {
        return { uploaded: 0, skipped };
      }

      return runClientActionSpan(
        { name: "ui.uploadReactions" },
        async (scope) => {
          const totalBytes = validFiles.reduce((acc, f) => acc + f.size, 0);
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

          let uploaded = 0;
          const concurrency = 4;
          let cursor = 0;

          const worker = async () => {
            while (cursor < validFiles.length) {
              const idx = cursor++;
              const file = validFiles[idx];
              const mediaType = detectMediaType(file);

              if (!mediaType) continue;

              try {
                const mimeType =
                  file.type ||
                  (mediaType === "gif"
                    ? "image/gif"
                    : mediaType === "video"
                      ? "video/mp4"
                      : "image/png");

                const target = await createUploadTarget({
                  mimeType,
                  traceparent: scope.carrier.traceparent,
                  requestId: scope.carrier.requestId,
                });

                if (target.provider === "r2") {
                  const res = await scope.fetch(target.uploadUrl, {
                    method: "PUT",
                    headers: target.headers,
                    body: file,
                  });

                  if (!res.ok) throw new Error(`Upload failed (${res.status})`);

                  await createFromUpload({
                    r2Key: target.r2Key,
                    mediaType,
                    mimeType,
                    fileName: file.name,
                    userNotes: options?.userNotes,
                    sfw: options?.sfw ?? true,
                    traceparent: scope.carrier.traceparent,
                    requestId: scope.carrier.requestId,
                  });
                } else {
                  const res = await scope.fetch(target.uploadUrl, {
                    method: "POST",
                    headers: { "Content-Type": mimeType },
                    body: file,
                  });

                  if (!res.ok) throw new Error(`Upload failed (${res.status})`);

                  const parsedUpload = UploadStorageResponseSchema.parse(
                    await res.json(),
                  );

                  const storageId = brandStorageId(parsedUpload.storageId);

                  await createFromUpload({
                    storageId,
                    mediaType,
                    mimeType,
                    fileName: file.name,
                    userNotes: options?.userNotes,
                    sfw: options?.sfw ?? true,
                    traceparent: scope.carrier.traceparent,
                    requestId: scope.carrier.requestId,
                  });
                }

                uploaded++;
              } finally {
                setProgress((prev) =>
                  prev ? { ...prev, completed: prev.completed + 1 } : null,
                );
              }
            }
          };

          await Promise.all(
            Array.from(
              { length: Math.min(concurrency, validFiles.length) },
              () => worker(),
            ),
          );

          setProgress(null);
          enrichClient({ upload: { uploaded_count: uploaded } }, scope.context);

          return { uploaded, skipped };
        },
      );
    },
    [createFromUpload, createUploadTarget],
  );

  return { uploadFiles, progress };
}
