"use node";

import jpeg from "jpeg-js";
import { GifReader } from "omggif";

const DEFAULT_MAX_DIMENSION = 360;
const JPEG_QUALITY = 82;
const BG_R = 36;
const BG_G = 39;
const BG_B = 46;

function compositeRgbaOnBackground(rgba: Uint8Array): void {
  for (let i = 0; i < rgba.length; i += 4) {
    const alpha = rgba[i + 3];

    if (alpha === 255) continue;

    if (alpha === 0) {
      rgba[i] = BG_R;
      rgba[i + 1] = BG_G;
      rgba[i + 2] = BG_B;
      rgba[i + 3] = 255;
      continue;
    }

    const a = alpha / 255;
    const inv = 1 - a;
    rgba[i] = Math.round(rgba[i] * a + BG_R * inv);
    rgba[i + 1] = Math.round(rgba[i + 1] * a + BG_G * inv);
    rgba[i + 2] = Math.round(rgba[i + 2] * a + BG_B * inv);
    rgba[i + 3] = 255;
  }
}

interface RgbaFrame {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
}

function downscaleRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  maxDimension: number,
): RgbaFrame {
  if (srcW <= maxDimension && srcH <= maxDimension) {
    return { data: src, width: srcW, height: srcH };
  }

  const scale = maxDimension / Math.max(srcW, srcH);
  const dstW = Math.max(1, Math.round(srcW * scale));
  const dstH = Math.max(1, Math.round(srcH * scale));
  const dst = new Uint8Array(dstW * dstH * 4);

  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.floor(y * yRatio);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.floor((y + 1) * yRatio)));

    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.floor(x * xRatio);
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.floor((x + 1) * xRatio)));

      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;

      for (let sy = sy0; sy < sy1; sy++) {
        const rowOffset = sy * srcW;

        for (let sx = sx0; sx < sx1; sx++) {
          const idx = (rowOffset + sx) * 4;
          r += src[idx];
          g += src[idx + 1];
          b += src[idx + 2];
          count++;
        }
      }

      const dstIdx = (y * dstW + x) * 4;
      dst[dstIdx] = Math.round(r / count);
      dst[dstIdx + 1] = Math.round(g / count);
      dst[dstIdx + 2] = Math.round(b / count);
      dst[dstIdx + 3] = 255;
    }
  }

  return { data: dst, width: dstW, height: dstH };
}

/**
 * Decodes frame 0 of an animated GIF and encodes a compact static JPEG thumbnail.
 * Returns null if the input is not a valid GIF or cannot be decoded.
 */
export function extractGifFirstFrameJpeg(
  gifBytes: Uint8Array,
  maxDimension = DEFAULT_MAX_DIMENSION,
): Uint8Array | null {
  try {
    const reader = new GifReader(gifBytes);

    if (reader.width <= 0 || reader.height <= 0 || reader.numFrames() <= 0) {
      return null;
    }

    const rgba = new Uint8Array(reader.width * reader.height * 4);
    reader.decodeAndBlitFrameRGBA(0, rgba);
    compositeRgbaOnBackground(rgba);

    const scaled = downscaleRgba(
      rgba,
      reader.width,
      reader.height,
      maxDimension,
    );

    const encoded = jpeg.encode(
      {
        data: scaled.data,
        width: scaled.width,
        height: scaled.height,
      },
      JPEG_QUALITY,
    );

    return new Uint8Array(
      encoded.data.buffer,
      encoded.data.byteOffset,
      encoded.data.byteLength,
    );
  } catch {
    return null;
  }
}
