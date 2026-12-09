import { useMutation } from "convex/react";
import { useCallback, useState } from "react";
import { api } from "../../convex/_generated/api";
import { detectMediaType } from "../lib/media";
import {
  runClientActionSpan,
  tracedClientFetch,
} from "../telemetry/tracing";

export interface UploadProgress {
  total: number;
  completed: number;
  skipped: number;
}

export function useReactionUploader() {
  const generateUploadUrl = useMutation(api.reactions.generateUploadUrl);
  const createFromUpload = useMutation(api.reactions.createFromUpload);
  const [progress, setProgress] = useState<UploadProgress | null>(null);

  const uploadFiles = useCallback(
    async (
      files: File[],
      options?: { userNotes?: string; sfw?: boolean },
    ): Promise<{ uploaded: number; skipped: number }> => {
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
        async (_span, carrier) => {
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
                const postUrl = await generateUploadUrl();
                const mimeType =
                  file.type ||
                  (mediaType === "gif"
                    ? "image/gif"
                    : mediaType === "video"
                      ? "video/mp4"
                      : "image/png");

                const res = await tracedClientFetch(postUrl, {
                  method: "POST",
                  headers: { "Content-Type": mimeType },
                  body: file,
                });
                if (!res.ok) throw new Error(`Upload failed (${res.status})`);
                const { storageId } = (await res.json()) as {
                  storageId: string;
                };

                await createFromUpload({
                  storageId: storageId as never,
                  mediaType,
                  mimeType,
                  fileName: file.name,
                  userNotes: options?.userNotes,
                  sfw: options?.sfw ?? true,
                  traceparent: carrier.traceparent,
                  requestId: carrier.requestId,
                });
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
          return { uploaded, skipped };
        },
      );
    },
    [createFromUpload, generateUploadUrl],
  );

  return { uploadFiles, progress };
}
