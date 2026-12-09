import {
  runClientActionSpan,
  tracedClient,
  tracedClientFetch,
} from "../telemetry/tracing";
import { enrichClient } from "../telemetry/wideEvent";

export type MediaType = "image" | "gif" | "video";

export interface ReactionItem {
  _id: string;
  _creationTime: number;
  mediaType: MediaType;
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
  sfw: boolean;
  favorite: boolean;
  useCount: number;
  lastUsedAt?: number;
  status: "indexing" | "ready" | "skipped" | "failed";
  errorMessage?: string;
  url: string | null;
  thumbnailUrl: string | null;
}

export function detectMediaType(file: File): MediaType | null {
  const mime = file.type.toLowerCase();
  const name = file.name.toLowerCase();

  if (mime === "image/gif" || name.endsWith(".gif")) {
    return "gif";
  }
  if (
    mime.startsWith("image/") ||
    /\.(png|jpe?g|webp|avif|bmp)$/.test(name)
  ) {
    return "image";
  }
  if (
    mime.startsWith("video/") ||
    /\.(mp4|webm|mov|m4v)$/.test(name)
  ) {
    return "video";
  }
  return null;
}

export function isXUrl(text: string): boolean {
  const trimmed = text.trim();
  return /^https?:\/\/(www\.|mobile\.)?(x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com)\/[^/]+\/status\/\d+/i.test(
    trimmed,
  );
}

export function isMobileDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
}

async function blobToPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;

  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    throw new Error("Could not initialize canvas context");
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((out) => {
      if (out) resolve(out);
      else reject(new Error("PNG conversion failed"));
    }, "image/png");
  });
}

function getExtension(mimeType: string, mediaType: MediaType): string {
  if (mimeType === "image/gif") return "gif";
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "video/webm") return "webm";
  if (mimeType === "video/quicktime") return "mov";
  if (mimeType === "video/mp4") return "mp4";
  if (mediaType === "gif") return "gif";
  if (mediaType === "video") return "mp4";
  return "png";
}

export function makeFileName(item: ReactionItem): string {
  if (item.fileName && item.fileName.includes(".")) {
    return item.fileName;
  }
  const ext = getExtension(item.mimeType, item.mediaType);
  const slug = (item.aiCaption || item.userNotes || "reaction")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return `${slug || "reaction"}.${ext}`;
}

export const copyImageToClipboard = tracedClient(
  "media.copyImageToClipboard",
  async (item: ReactionItem): Promise<void> => {
    if (!item.url) throw new Error("Media URL missing");
    if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
      throw new Error("Clipboard image copy is not supported in this browser");
    }

    // Safari requires passing a Promise<Blob> directly inside ClipboardItem
    // so clipboard access stays linked to the user gesture.
    const pngPromise = tracedClientFetch(item.url)
      .then((res) => {
        if (!res.ok) throw new Error("Failed to fetch image");
        return res.blob();
      })
      .then((blob) => blobToPngBlob(blob));

    await navigator.clipboard.write([
      new ClipboardItem({
        "image/png": pngPromise,
      }),
    ]);
  },
);

export const shareReactionFile = tracedClient(
  "media.shareReactionFile",
  async (item: ReactionItem): Promise<boolean> => {
    if (!item.url || typeof navigator.share !== "function") return false;
    const res = await tracedClientFetch(item.url);
    if (!res.ok) throw new Error("Failed to fetch media");
    const blob = await res.blob();
    const fileName = makeFileName(item);
    const file = new File([blob], fileName, {
      type: item.mimeType || blob.type || "application/octet-stream",
    });

    if (navigator.canShare && !navigator.canShare({ files: [file] })) {
      return false;
    }

    await navigator.share({
      files: [file],
    });
    return true;
  },
);

export const downloadReactionFile = tracedClient(
  "media.downloadReactionFile",
  async (item: ReactionItem): Promise<void> => {
    if (!item.url) throw new Error("Media URL missing");
    const res = await tracedClientFetch(item.url);
    if (!res.ok) throw new Error("Failed to fetch media");
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = makeFileName(item);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
  },
);

/**
 * Primary one-click / one-tap action tailored to platform & media type:
 * - Static image on desktop: copies PNG straight to clipboard (ready for Teams Ctrl+V)
 * - Static image on mobile: tries clipboard copy, falls back to iOS/Android Share Sheet
 * - GIF/Video on mobile: opens native Share Sheet with file (ready for X/IG/Messages)
 * - GIF/Video on desktop: downloads file cleanly (ready to drag into Teams)
 */
export async function performPrimaryAction(
  item: ReactionItem,
): Promise<{ action: "copied" | "shared" | "downloaded" }> {
  return runClientActionSpan(
    {
      name: "ui.useReaction",
      initial: { "reaction.id": item._id },
    },
    async (scope) => {
      const mobile = isMobileDevice();
      enrichClient(
        {
          reaction: { media_type: item.mediaType, sfw: item.sfw },
          client: { mobile },
        },
        scope.context,
      );

      if (item.mediaType === "image") {
        try {
          await scope.withContext(() => copyImageToClipboard(item));
          enrichClient({ reaction: { action: "copied" } }, scope.context);
          return { action: "copied" };
        } catch {
          if (mobile) {
            const shared = await scope.withContext(() =>
              shareReactionFile(item),
            );
            if (shared) {
              enrichClient({ reaction: { action: "shared" } }, scope.context);
              return { action: "shared" };
            }
          }
          await scope.withContext(() => downloadReactionFile(item));
          enrichClient({ reaction: { action: "downloaded" } }, scope.context);
          return { action: "downloaded" };
        }
      }

      // GIF or Video
      if (mobile) {
        try {
          const shared = await scope.withContext(() =>
            shareReactionFile(item),
          );
          if (shared) {
            enrichClient({ reaction: { action: "shared" } }, scope.context);
            return { action: "shared" };
          }
        } catch (err) {
          // User cancelling native share sheet shouldn't trigger download
          if (err instanceof DOMException && err.name === "AbortError") {
            enrichClient(
              { reaction: { action: "share_cancelled" } },
              scope.context,
            );
            throw err;
          }
        }
      }

      await scope.withContext(() => downloadReactionFile(item));
      enrichClient({ reaction: { action: "downloaded" } }, scope.context);
      return { action: "downloaded" };
    },
  );
}
