import { tracedClientFetch } from "../telemetry/tracing";

export const MEDIA_CACHE_NAME = "reaction-vault-media-v1";

export interface MediaCacheStore {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
  delete(request: string): Promise<boolean>;
}

export interface CachedBlobResult {
  readonly blob: Blob;
  readonly cacheHit: boolean;
}

export interface FetchCachedMediaParams {
  readonly cacheKey: string;
  readonly url: string;
  readonly cache?: MediaCacheStore | null;
  readonly fetcher?: (url: string) => Promise<Response>;
  readonly origin?: string;
}

const inflightFetches = new Map<string, Promise<CachedBlobResult>>();
const objectUrlByKey = new Map<string, string>();
let openCachePromise: Promise<MediaCacheStore | null> | null = null;

export function buildMediaCacheUrl(cacheKey: string, origin?: string): string {
  const baseOrigin =
    origin ??
    (globalThis.location !== undefined &&
    globalThis.location.origin !== "null" &&
    globalThis.location.origin.startsWith("http")
      ? globalThis.location.origin
      : "https://reaction-vault.cache");

  return `${baseOrigin}/__media_cache__/${encodeURIComponent(cacheKey)}`;
}

async function getDefaultCache(): Promise<MediaCacheStore | null> {
  if (globalThis.caches === undefined) return null;

  if (!openCachePromise) {
    openCachePromise = globalThis.caches
      .open(MEDIA_CACHE_NAME)
      .then((cache): MediaCacheStore => cache)
      .catch(() => null);
  }

  return await openCachePromise;
}

export async function fetchCachedMediaBlob(
  params: FetchCachedMediaParams,
): Promise<CachedBlobResult> {
  const cacheUrl = buildMediaCacheUrl(params.cacheKey, params.origin);
  const useDefaultCache = params.cache === undefined;
  const dedupeKey = useDefaultCache ? cacheUrl : null;

  if (dedupeKey) {
    const existing = inflightFetches.get(dedupeKey);

    if (existing) return await existing;
  }

  const run = async (): Promise<CachedBlobResult> => {
    const cache = useDefaultCache ? await getDefaultCache() : params.cache;

    if (cache) {
      try {
        const cachedResponse = await cache.match(cacheUrl);

        if (cachedResponse && cachedResponse.ok) {
          const blob = await cachedResponse.blob();

          return { blob, cacheHit: true };
        }
      } catch {
        // Ignore CacheStorage read errors and fall through to network
      }
    }

    const fetcher = params.fetcher ?? tracedClientFetch;
    const response = await fetcher(params.url);

    if (!response.ok) {
      throw new Error(`Failed to fetch media (${response.status})`);
    }

    if (cache) {
      try {
        await cache.put(cacheUrl, response.clone());
      } catch {
        // QuotaExceededError or private browsing: still serve the fetched blob
      }
    }

    const blob = await response.blob();

    return { blob, cacheHit: false };
  };

  const promise = run();

  if (dedupeKey) {
    inflightFetches.set(dedupeKey, promise);

    try {
      return await promise;
    } finally {
      inflightFetches.delete(dedupeKey);
    }
  }

  return await promise;
}

export function getCachedObjectUrlSync(cacheKey: string): string | undefined {
  return objectUrlByKey.get(cacheKey);
}

export async function resolveCachedObjectUrl(
  params: FetchCachedMediaParams,
): Promise<{ readonly objectUrl: string; readonly cacheHit: boolean }> {
  const existing = objectUrlByKey.get(params.cacheKey);

  if (existing) {
    return { objectUrl: existing, cacheHit: true };
  }

  const { blob, cacheHit } = await fetchCachedMediaBlob(params);

  // Another caller may have populated objectUrlByKey while we awaited.
  const raced = objectUrlByKey.get(params.cacheKey);

  if (raced) {
    return { objectUrl: raced, cacheHit };
  }

  const objectUrl = URL.createObjectURL(blob);
  objectUrlByKey.set(params.cacheKey, objectUrl);

  return { objectUrl, cacheHit };
}

export async function evictCachedMedia(
  cacheKey: string,
  cache?: MediaCacheStore | null,
  origin?: string,
): Promise<void> {
  const existingUrl = objectUrlByKey.get(cacheKey);

  if (existingUrl) {
    objectUrlByKey.delete(cacheKey);
    URL.revokeObjectURL(existingUrl);
  }

  const store = cache === undefined ? await getDefaultCache() : cache;

  if (!store) return;

  try {
    await store.delete(buildMediaCacheUrl(cacheKey, origin));
  } catch {
    // Ignore storage eviction errors
  }
}
