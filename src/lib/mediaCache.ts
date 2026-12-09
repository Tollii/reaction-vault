import { tracedClientFetch } from "../telemetry/tracing";

export const MEDIA_CACHE_NAME = "reaction-vault-media-v1";
export const MAX_CACHE_ENTRIES = 300;
export const MAX_WARM_OBJECT_URLS = 60;

export interface MediaCacheStore {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
  delete(request: string): Promise<boolean>;
  keys?(): Promise<ReadonlyArray<{ readonly url: string }>>;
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
  readonly maxEntries?: number;
}

export interface ObjectUrlLease {
  readonly objectUrl: string;
  readonly cacheHit: boolean;
  readonly release: () => void;
}

interface ObjectUrlEntry {
  readonly url: string;
  refCount: number;
}

const inflightFetches = new Map<string, Promise<CachedBlobResult>>();
const objectUrls = new Map<string, ObjectUrlEntry>();
const warmUnreferencedKeys: string[] = [];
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

function removeFromWarmQueue(cacheKey: string): void {
  const idx = warmUnreferencedKeys.indexOf(cacheKey);

  if (idx !== -1) {
    warmUnreferencedKeys.splice(idx, 1);
  }
}

function pruneWarmObjectUrls(maxWarm = MAX_WARM_OBJECT_URLS): void {
  while (warmUnreferencedKeys.length > maxWarm) {
    const oldestKey = warmUnreferencedKeys.shift();

    if (!oldestKey) break;

    const entry = objectUrls.get(oldestKey);

    if (entry && entry.refCount === 0) {
      objectUrls.delete(oldestKey);
      URL.revokeObjectURL(entry.url);
    }
  }
}

async function enforceCacheEntryCap(
  cache: MediaCacheStore,
  maxEntries: number,
): Promise<void> {
  if (!cache.keys || maxEntries <= 0) return;

  try {
    const existingKeys = await cache.keys();

    if (existingKeys.length <= maxEntries) return;

    const excessCount = existingKeys.length - maxEntries;

    for (let i = 0; i < excessCount; i++) {
      await cache.delete(existingKeys[i].url);
    }
  } catch {
    // Ignore eviction errors
  }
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
        await enforceCacheEntryCap(
          cache,
          params.maxEntries ?? MAX_CACHE_ENTRIES,
        );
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

function createLease(
  cacheKey: string,
  entry: ObjectUrlEntry,
  cacheHit: boolean,
  maxWarm = MAX_WARM_OBJECT_URLS,
): ObjectUrlLease {
  entry.refCount++;
  removeFromWarmQueue(cacheKey);
  let released = false;

  return {
    objectUrl: entry.url,
    cacheHit,
    release: () => {
      if (released) return;
      released = true;

      const current = objectUrls.get(cacheKey);

      if (!current || current !== entry) return;

      current.refCount = Math.max(0, current.refCount - 1);

      if (current.refCount === 0) {
        removeFromWarmQueue(cacheKey);
        warmUnreferencedKeys.push(cacheKey);
        pruneWarmObjectUrls(maxWarm);
      }
    },
  };
}

export function getCachedObjectUrlSync(cacheKey: string): string | undefined {
  return objectUrls.get(cacheKey)?.url;
}

export async function acquireCachedObjectUrl(
  params: FetchCachedMediaParams & { readonly maxWarmObjectUrls?: number },
): Promise<ObjectUrlLease> {
  const maxWarm = params.maxWarmObjectUrls ?? MAX_WARM_OBJECT_URLS;
  const existing = objectUrls.get(params.cacheKey);

  if (existing) {
    return createLease(params.cacheKey, existing, true, maxWarm);
  }

  const { blob, cacheHit } = await fetchCachedMediaBlob(params);

  // Another caller may have populated objectUrls while we awaited.
  const raced = objectUrls.get(params.cacheKey);

  if (raced) {
    return createLease(params.cacheKey, raced, cacheHit, maxWarm);
  }

  const entry: ObjectUrlEntry = {
    url: URL.createObjectURL(blob),
    refCount: 0,
  };

  objectUrls.set(params.cacheKey, entry);

  return createLease(params.cacheKey, entry, cacheHit, maxWarm);
}

export async function evictCachedMedia(
  cacheKey: string,
  cache?: MediaCacheStore | null,
  origin?: string,
): Promise<void> {
  removeFromWarmQueue(cacheKey);
  const existing = objectUrls.get(cacheKey);

  if (existing) {
    objectUrls.delete(cacheKey);
    URL.revokeObjectURL(existing.url);
  }

  const store = cache === undefined ? await getDefaultCache() : cache;

  if (!store) return;

  try {
    await store.delete(buildMediaCacheUrl(cacheKey, origin));
  } catch {
    // Ignore storage eviction errors
  }
}

export async function clearMediaCache(): Promise<void> {
  warmUnreferencedKeys.length = 0;

  for (const entry of objectUrls.values()) {
    URL.revokeObjectURL(entry.url);
  }

  objectUrls.clear();
  openCachePromise = null;

  if (globalThis.caches === undefined) return;

  try {
    await globalThis.caches.delete(MEDIA_CACHE_NAME);
  } catch {
    // Ignore CacheStorage cleanup errors
  }
}
