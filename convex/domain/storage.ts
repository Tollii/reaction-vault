export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

export type StorageProvider = "r2" | "convex";

export type UploadTarget =
  | {
      readonly provider: "r2";
      readonly uploadUrl: string;
      readonly method: "PUT";
      readonly r2Key: string;
      readonly headers: {
        readonly "Content-Type": string;
        readonly "Cache-Control": string;
      };
    }
  | {
      readonly provider: "convex";
      readonly uploadUrl: string;
      readonly method: "POST";
    };

export function extensionForMimeType(mimeType: string): string {
  const normalized = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";

  switch (normalized) {
    case "image/gif":
      return "gif";
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/avif":
      return "avif";
    case "image/bmp":
      return "bmp";
    case "video/webm":
      return "webm";
    case "video/quicktime":
      return "mov";
    case "video/mp4":
      return "mp4";
    default:
      if (normalized.startsWith("video/")) return "mp4";

      if (normalized.startsWith("image/")) return "png";

      return "bin";
  }
}

function sanitizeKeySegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "item";
}

export function generateR2ObjectKey(params: {
  readonly prefix?: string;
  readonly userId: string;
  readonly mimeType: string;
  readonly suffix?: string;
  readonly uuid?: string;
}): string {
  const prefix = sanitizeKeySegment(params.prefix?.trim() || "media");
  const userSeg = sanitizeKeySegment(params.userId);
  const id = params.uuid ?? globalThis.crypto.randomUUID();
  const suffix = params.suffix ? `-${sanitizeKeySegment(params.suffix)}` : "";
  const ext = extensionForMimeType(params.mimeType);

  return `${prefix}/${userSeg}/${id}${suffix}.${ext}`;
}

export function buildR2PublicUrl(publicBaseUrl: string, key: string): string {
  const base = publicBaseUrl.replace(/\/+$/, "");

  const encodedPath = key
    .split("/")
    .flatMap((segment) => (segment.length > 0 ? [encodeURIComponent(segment)] : []))
    .join("/");

  return `${base}/${encodedPath}`;
}

export function isUserOwnedR2Key(
  key: string,
  userId: string,
  expectedPrefix?: string,
): boolean {
  if (!key || key.includes("..") || key.startsWith("/") || key.includes("\\")) {
    return false;
  }

  const segments = key.split("/");

  if (segments.length !== 3) return false;

  const [prefixSeg, userSeg, fileSeg] = segments;

  if (!prefixSeg || !fileSeg) return false;

  if (expectedPrefix && prefixSeg !== sanitizeKeySegment(expectedPrefix)) {
    return false;
  }

  return userSeg === sanitizeKeySegment(userId);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";

  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }

  return out;
}

export async function sha256Hex(
  input: ArrayBuffer | Uint8Array,
): Promise<string> {
  const bytes =
    input instanceof Uint8Array
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(input);

  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);

  return bytesToHex(new Uint8Array(digest));
}
