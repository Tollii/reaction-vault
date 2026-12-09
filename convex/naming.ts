export type MediaType = "image" | "gif" | "video";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function randomSuffix(length = 5): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";

  for (let i = 0; i < length; i++) {
    out += ALPHABET[bytes[i] % ALPHABET.length];
  }

  return out;
}

export function extensionFromMime(
  mimeType: string,
  mediaType: MediaType,
  fallbackFileName?: string,
): string {
  const mime = mimeType.toLowerCase().split(";")[0]?.trim() || "";

  if (mime === "image/gif") return "gif";

  if (mime === "image/png") return "png";

  if (mime === "image/jpeg" || mime === "image/jpg") return "jpg";

  if (mime === "image/webp") return "webp";

  if (mime === "image/avif") return "avif";

  if (mime === "video/webm") return "webm";

  if (mime === "video/quicktime") return "mov";

  if (mime === "video/mp4") return "mp4";

  if (fallbackFileName) {
    const extMatch = fallbackFileName.toLowerCase().match(/\.([a-z0-9]{2,5})$/);

    if (extMatch) return extMatch[1];
  }

  if (mediaType === "gif") return "gif";

  if (mediaType === "video") return "mp4";

  return "png";
}

export function slugifyTitle(
  raw: string | undefined,
  fallback = "reaction",
): string {
  if (!raw) return fallback;

  const cleaned = raw
    // Drop URLs and @handles if derived from tweet text
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/@\w+/g, "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!cleaned) return fallback;

  if (cleaned.length <= 36) return cleaned;

  const sliced = cleaned.slice(0, 36);
  const lastDash = sliced.lastIndexOf("-");

  return (lastDash >= 12 ? sliced.slice(0, lastDash) : sliced).replace(
    /-+$/g,
    "",
  );
}

export function buildDescriptiveFileName(params: {
  baseText?: string;
  mimeType: string;
  mediaType: MediaType;
  fallbackFileName?: string;
}): string {
  const fallbackSlug =
    params.mediaType === "video"
      ? "video-clip"
      : params.mediaType === "gif"
        ? "reaction-gif"
        : "reaction";

  const slug = slugifyTitle(params.baseText, fallbackSlug);
  const suffix = randomSuffix(5);

  const ext = extensionFromMime(
    params.mimeType,
    params.mediaType,
    params.fallbackFileName,
  );

  return `${slug}-${suffix}.${ext}`;
}
