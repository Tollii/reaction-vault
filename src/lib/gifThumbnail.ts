export interface GeneratedThumbnail {
  readonly blob: Blob;
  readonly mimeType: string;
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Extracts a compact static first-frame thumbnail from a GIF in the browser
 * so the contact-sheet grid loads ~20 KB thumbnails instead of multi-MB GIFs.
 */
export async function generateGifThumbnail(
  file: Blob,
  maxDimension = 360,
): Promise<GeneratedThumbnail | null> {
  if (
    globalThis.document === undefined ||
    globalThis.createImageBitmap === undefined
  ) {
    return null;
  }

  let bitmap: ImageBitmap | null = null;

  try {
    bitmap = await globalThis.createImageBitmap(file);

    if (bitmap.width <= 0 || bitmap.height <= 0) {
      return null;
    }

    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = globalThis.document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext("2d");

    if (!ctx) return null;

    ctx.drawImage(bitmap, 0, 0, width, height);

    const webp = await canvasToBlob(canvas, "image/webp", 0.82);

    if (webp && webp.type === "image/webp" && webp.size > 0) {
      return { blob: webp, mimeType: "image/webp" };
    }

    const jpeg = await canvasToBlob(canvas, "image/jpeg", 0.82);

    if (jpeg && jpeg.size > 0) {
      return { blob: jpeg, mimeType: "image/jpeg" };
    }

    return null;
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}
