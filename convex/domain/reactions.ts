import type { Id } from "../_generated/dataModel";

export type MediaType = "image" | "gif" | "video";

export type IndexingState =
  | { readonly status: "indexing" }
  | {
      readonly status: "ready";
      readonly caption?: string;
      readonly vibes?: string;
      readonly ocrText?: string;
    }
  | { readonly status: "skipped"; readonly reason?: string }
  | { readonly status: "failed"; readonly errorMessage: string };

export interface ReactionSource {
  readonly url?: string;
  readonly author?: string;
  readonly text?: string;
}

export interface HydratedReactionRow {
  readonly _id: Id<"reactions">;
  readonly _creationTime: number;
  readonly userId: Id<"users">;
  readonly storageId?: Id<"_storage">;
  readonly thumbnailStorageId?: Id<"_storage">;
  readonly r2Key?: string;
  readonly r2ThumbnailKey?: string;
  readonly mediaType: MediaType;
  readonly mimeType: string;
  readonly fileName?: string;
  readonly width?: number;
  readonly height?: number;
  readonly sourceUrl?: string;
  readonly sourceAuthor?: string;
  readonly sourceText?: string;
  readonly aiCaption?: string;
  readonly aiVibes?: string;
  readonly aiOcrText?: string;
  readonly userNotes?: string;
  readonly searchText: string;
  readonly sfw: boolean;
  readonly favorite: boolean;
  readonly useCount: number;
  readonly lastUsedAt?: number;
  readonly status: "indexing" | "ready" | "skipped" | "failed";
  readonly errorMessage?: string;
  readonly url: string | null;
  readonly thumbnailUrl: string | null;
}

export interface Reaction {
  readonly _id: Id<"reactions">;
  readonly _creationTime: number;
  readonly mediaKey: string;
  readonly thumbnailKey?: string;
  readonly mediaType: MediaType;
  readonly mimeType: string;
  readonly fileName?: string;
  readonly width?: number;
  readonly height?: number;
  readonly userNotes?: string;
  readonly sfw: boolean;
  readonly favorite: boolean;
  readonly useCount: number;
  readonly lastUsedAt?: number;
  readonly url: string | null;
  readonly thumbnailUrl: string | null;
  readonly indexing: IndexingState;
  readonly source: ReactionSource | null;
}

export type SemanticSearchMode =
  | "hybrid"
  | "keyword"
  | "empty"
  | "unauthenticated";

export interface SemanticSearchResponse {
  readonly results: HydratedReactionRow[];
  readonly mode: SemanticSearchMode;
}

export interface XPostRef {
  readonly host: string;
  readonly user: string;
  readonly postId: string;
  readonly canonicalUrl: string;
}

const ALLOWED_X_HOSTS = new Set([
  "x.com",
  "twitter.com",
  "fxtwitter.com",
  "vxtwitter.com",
  "fixupx.com",
]);

export function parseIndexingState(row: {
  readonly status: "indexing" | "ready" | "skipped" | "failed";
  readonly aiCaption?: string;
  readonly aiVibes?: string;
  readonly aiOcrText?: string;
  readonly errorMessage?: string;
}): IndexingState {
  switch (row.status) {
    case "indexing":
      return { status: "indexing" };

    case "ready":
      return {
        status: "ready",
        caption: row.aiCaption,
        vibes: row.aiVibes,
        ocrText: row.aiOcrText,
      };

    case "skipped":
      return {
        status: "skipped",
        reason: row.errorMessage,
      };

    case "failed":
      return {
        status: "failed",
        errorMessage: row.errorMessage ?? "AI indexing failed.",
      };
  }
}

export function parseHydratedReaction(row: HydratedReactionRow): Reaction {
  const hasSource = Boolean(row.sourceUrl || row.sourceText || row.sourceAuthor);

  const source: ReactionSource | null = hasSource
    ? {
        url: row.sourceUrl,
        author: row.sourceAuthor,
        text: row.sourceText,
      }
    : null;

  return {
    _id: row._id,
    _creationTime: row._creationTime,
    mediaKey: row.r2Key ?? row.storageId ?? row._id,
    thumbnailKey: row.r2ThumbnailKey ?? row.thumbnailStorageId,
    mediaType: row.mediaType,
    mimeType: row.mimeType,
    fileName: row.fileName,
    width: row.width,
    height: row.height,
    userNotes: row.userNotes,
    sfw: row.sfw,
    favorite: row.favorite,
    useCount: row.useCount,
    lastUsedAt: row.lastUsedAt,
    url: row.url,
    thumbnailUrl: row.thumbnailUrl,
    indexing: parseIndexingState(row),
    source,
  };
}

export function composeSearchText(parts: {
  readonly aiCaption?: string;
  readonly aiVibes?: string;
  readonly aiOcrText?: string;
  readonly sourceText?: string;
  readonly sourceAuthor?: string;
  readonly userNotes?: string;
  readonly fileName?: string;
}): string {
  return [
    parts.aiCaption,
    parts.aiVibes,
    parts.aiOcrText,
    parts.userNotes,
    parts.sourceText,
    parts.sourceAuthor ? `@${parts.sourceAuthor}` : undefined,
    parts.fileName,
  ]
    .filter((p): p is string => Boolean(p && p.trim()))
    .join(" · ")
    .trim();
}

export function parseMediaType(
  mimeType: string,
  fileName?: string,
): MediaType | null {
  const mime = mimeType.toLowerCase();
  const name = (fileName ?? "").toLowerCase();

  if (mime === "image/gif" || name.endsWith(".gif")) {
    return "gif";
  }

  if (
    mime.startsWith("image/") ||
    /\.(png|jpe?g|webp|avif|bmp)$/.test(name)
  ) {
    return "image";
  }

  if (mime.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/.test(name)) {
    return "video";
  }

  return null;
}

export function parseXPostRef(rawUrl: string): XPostRef | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^(www|mobile)\./i, "").toLowerCase();

    if (!ALLOWED_X_HOSTS.has(host)) return null;

    const match = parsed.pathname.match(/^\/([^/]+)\/status\/(\d+)/i);

    if (!match) return null;

    const [, user, postId] = match;

    return {
      host,
      user,
      postId,
      canonicalUrl: `https://x.com/${user}/status/${postId}`,
    };
  } catch {
    return null;
  }
}
