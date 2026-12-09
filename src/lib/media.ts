import {
  parseHydratedReaction,
  parseMediaType,
  parseXPostRef,
  type HydratedReactionRow,
  type IndexingState,
  type MediaType,
  type Reaction,
  type ReactionSource,
} from "../../convex/domain/reactions";
import {
  runClientActionSpan,
  tracedClient,
} from "../telemetry/tracing";
import { enrichClient } from "../telemetry/wideEvent";
import { fetchCachedMediaBlob } from "./mediaCache";

export {
  parseHydratedReaction,
  parseMediaType,
  parseXPostRef,
  type HydratedReactionRow,
  type IndexingState,
  type MediaType,
  type Reaction,
  type ReactionSource,
};

export function detectMediaType(file: File): MediaType | null {
  return parseMediaType(file.type, file.name);
}

export function isXUrl(text: string): boolean {
  return parseXPostRef(text) !== null;
}

export function isMobileDevice(): boolean {
  if (globalThis.navigator === undefined) return false;

  return /iPhone|iPad|iPod|Android/i.test(globalThis.navigator.userAgent);
}

export function canUseWebShare(): boolean {
  return Boolean(globalThis.navigator?.share);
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

export function getReactionCaption(item: Reaction): string | undefined {
  return item.indexing.status === "ready" ? item.indexing.caption : undefined;
}

export function makeFileName(item: Reaction): string {
  if (item.fileName && item.fileName.includes(".")) {
    return item.fileName;
  }

  const ext = getExtension(item.mimeType, item.mediaType);
  const caption = getReactionCaption(item);

  const slug = (caption || item.userNotes || "reaction")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);

  return `${slug || "reaction"}.${ext}`;
}

export const copyImageToClipboard = tracedClient(
  "media.copyImageToClipboard",
  async (item: Reaction): Promise<void> => {
    if (!item.url) throw new Error("Media URL missing");

    if (
      !globalThis.navigator?.clipboard ||
      globalThis.ClipboardItem === undefined
    ) {
      throw new Error("Clipboard image copy is not supported in this browser");
    }

    // Safari requires passing a Promise<Blob> directly inside ClipboardItem
    // so clipboard access stays linked to the user gesture.
    const pngPromise = fetchCachedMediaBlob({
      cacheKey: item.mediaKey,
      url: item.url,
    }).then(({ blob, cacheHit }) => {
      enrichClient({ media: { cache_hit: cacheHit } });

      return blobToPngBlob(blob);
    });

    await globalThis.navigator.clipboard.write([
      new globalThis.ClipboardItem({
        "image/png": pngPromise,
      }),
    ]);
  },
);

export const shareReactionFile = tracedClient(
  "media.shareReactionFile",
  async (item: Reaction): Promise<boolean> => {
    if (!item.url || !canUseWebShare()) return false;

    const { blob, cacheHit } = await fetchCachedMediaBlob({
      cacheKey: item.mediaKey,
      url: item.url,
    });

    enrichClient({ media: { cache_hit: cacheHit } });
    const fileName = makeFileName(item);

    const file = new File([blob], fileName, {
      type: item.mimeType || blob.type || "application/octet-stream",
    });

    if (
      globalThis.navigator.canShare &&
      !globalThis.navigator.canShare({ files: [file] })
    ) {
      return false;
    }

    await globalThis.navigator.share({
      files: [file],
    });

    return true;
  },
);

export const downloadReactionFile = tracedClient(
  "media.downloadReactionFile",
  async (item: Reaction): Promise<void> => {
    if (!item.url) throw new Error("Media URL missing");

    const { blob, cacheHit } = await fetchCachedMediaBlob({
      cacheKey: item.mediaKey,
      url: item.url,
    });

    enrichClient({ media: { cache_hit: cacheHit } });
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

export type PrimaryActionOutcome =
  | { readonly action: "copied" }
  | { readonly action: "shared" }
  | { readonly action: "downloaded" };

/**
 * Primary one-click / one-tap action tailored to platform & media type:
 * - Static image on desktop: copies PNG straight to clipboard (ready for Teams Ctrl+V)
 * - Static image on mobile: tries clipboard copy, falls back to iOS/Android Share Sheet
 * - GIF/Video on mobile: opens native Share Sheet with file (ready for X/IG/Messages)
 * - GIF/Video on desktop: downloads file cleanly (ready to drag into Teams)
 */
export async function performPrimaryAction(
  item: Reaction,
): Promise<PrimaryActionOutcome> {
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
