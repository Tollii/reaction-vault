// Browser Media Adapter: CacheStorage LRU, ObjectURL leases, Clipboard PNG, Web Share, GIF Thumbnails, SHA-256

export const MEDIA_CACHE_NAME = "reaction-vault-media-v1";
const MAX_CACHE_ENTRIES = 300;
const MAX_WARM_OBJECT_URLS = 60;

const inflightFetches = new Map();
const objectUrls = new Map();
const warmUnreferencedKeys = [];
let openCachePromise = null;

function buildMediaCacheUrl(cacheKey) {
  const origin =
    globalThis.location &&
    globalThis.location.origin !== "null" &&
    globalThis.location.origin.startsWith("http")
      ? globalThis.location.origin
      : "https://reaction-vault.cache";
  return `${origin}/__media_cache__/${encodeURIComponent(cacheKey)}`;
}

async function getDefaultCache() {
  if (typeof caches === "undefined") return null;
  if (!openCachePromise) {
    openCachePromise = caches.open(MEDIA_CACHE_NAME).catch(() => null);
  }
  return await openCachePromise;
}

function removeFromWarmQueue(key) {
  const idx = warmUnreferencedKeys.indexOf(key);
  if (idx !== -1) warmUnreferencedKeys.splice(idx, 1);
}

function pruneWarmObjectUrls() {
  while (warmUnreferencedKeys.length > MAX_WARM_OBJECT_URLS) {
    const oldest = warmUnreferencedKeys.shift();
    if (!oldest) break;
    const entry = objectUrls.get(oldest);
    if (entry && entry.refCount === 0) {
      objectUrls.delete(oldest);
      URL.revokeObjectURL(entry.url);
    }
  }
}

async function enforceCacheCap(cache) {
  if (!cache || !cache.keys) return;
  try {
    const keys = await cache.keys();
    if (keys.length <= MAX_CACHE_ENTRIES) return;
    const excess = keys.length - MAX_CACHE_ENTRIES;
    for (let i = 0; i < excess; i++) {
      await cache.delete(keys[i].url);
    }
  } catch {
    // ignore
  }
}

export async function fetchCachedMediaBlob(cacheKey, url) {
  const cacheUrl = buildMediaCacheUrl(cacheKey);
  const existing = inflightFetches.get(cacheUrl);
  if (existing) return await existing;

  const promise = (async () => {
    const cache = await getDefaultCache();
    if (cache) {
      try {
        const hit = await cache.match(cacheUrl);
        if (hit && hit.ok) {
          return { blob: await hit.blob(), cacheHit: true };
        }
      } catch {
        // fall through
      }
    }

    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch media (${res.status})`);
    if (cache) {
      try {
        await cache.put(cacheUrl, res.clone());
        await enforceCacheCap(cache);
      } catch {
        // ignore quota/private mode errors
      }
    }
    return { blob: await res.blob(), cacheHit: false };
  })();

  inflightFetches.set(cacheUrl, promise);
  try {
    return await promise;
  } finally {
    inflightFetches.delete(cacheUrl);
  }
}

export async function resolveCachedObjectUrl(cacheKey, url) {
  const existing = objectUrls.get(cacheKey);
  if (existing) {
    removeFromWarmQueue(cacheKey);
    warmUnreferencedKeys.push(cacheKey);
    return existing.url;
  }
  const { blob } = await fetchCachedMediaBlob(cacheKey, url);
  const raced = objectUrls.get(cacheKey);
  if (raced) return raced.url;
  const objUrl = URL.createObjectURL(blob);
  objectUrls.set(cacheKey, { url: objUrl, refCount: 0 });
  warmUnreferencedKeys.push(cacheKey);
  pruneWarmObjectUrls();
  return objUrl;
}

export async function evictCachedMedia(cacheKey) {
  if (!cacheKey) return;
  removeFromWarmQueue(cacheKey);
  const entry = objectUrls.get(cacheKey);
  if (entry) {
    objectUrls.delete(cacheKey);
    URL.revokeObjectURL(entry.url);
  }
  const cache = await getDefaultCache();
  if (!cache) return;
  try {
    await cache.delete(buildMediaCacheUrl(cacheKey));
  } catch {
    // ignore
  }
}

export async function clearMediaCache() {
  warmUnreferencedKeys.length = 0;
  for (const entry of objectUrls.values()) {
    URL.revokeObjectURL(entry.url);
  }
  objectUrls.clear();
  openCachePromise = null;
  if (typeof caches !== "undefined") {
    try {
      await caches.delete(MEDIA_CACHE_NAME);
    } catch {
      // ignore
    }
  }
}

// Hydrates <img data-media-key data-media-url> and <video data-poster-key> lazily via IntersectionObserver
let mediaObserver = null;
function getMediaObserver() {
  if (mediaObserver || typeof IntersectionObserver === "undefined") return mediaObserver;
  mediaObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          mediaObserver.unobserve(entry.target);
          loadElementMedia(entry.target);
        }
      }
    },
    { rootMargin: "320px 0px" },
  );
  return mediaObserver;
}

function loadElementMedia(el) {
  if (el.tagName === "IMG") {
    const key = el.getAttribute("data-media-key");
    const url = el.getAttribute("data-media-url");
    if (!key || !url || el.__loadedKey === key) return;
    el.__loadedKey = key;

    const cached = objectUrls.get(key);
    if (cached) {
      el.src = cached.url;
      return;
    }

    // Show fallback thumbnail immediately while full GIF loads on hover
    const fbKey = el.getAttribute("data-fallback-key");
    if (fbKey && objectUrls.has(fbKey) && !el.src) {
      el.src = objectUrls.get(fbKey).url;
    }

    resolveCachedObjectUrl(key, url)
      .then((objUrl) => {
        if (el.getAttribute("data-media-key") === key) {
          el.src = objUrl;
        }
      })
      .catch(() => {
        if (el.getAttribute("data-media-key") === key) {
          el.src = url;
        }
      });
  } else if (el.tagName === "VIDEO") {
    const pKey = el.getAttribute("data-poster-key");
    const pUrl = el.getAttribute("data-poster-url");
    if (!pKey || !pUrl || el.__loadedPoster === pKey) return;
    el.__loadedPoster = pKey;
    const cached = objectUrls.get(pKey);
    if (cached) {
      el.poster = cached.url;
      return;
    }
    resolveCachedObjectUrl(pKey, pUrl)
      .then((objUrl) => {
        if (el.getAttribute("data-poster-key") === pKey) el.poster = objUrl;
      })
      .catch(() => {
        if (el.getAttribute("data-poster-key") === pKey) el.poster = pUrl;
      });
  }
}

export function hydrateMediaElements(root) {
  const observer = getMediaObserver();
  for (const el of root.querySelectorAll("img[data-media-key], video[data-poster-key]")) {
    const key = el.getAttribute("data-media-key") || el.getAttribute("data-poster-key");
    const alreadyLoaded = el.tagName === "IMG" ? el.__loadedKey === key : el.__loadedPoster === key;
    if (alreadyLoaded) continue;
    if (el.getAttribute("data-eager") === "1" || objectUrls.has(key) || !observer) {
      loadElementMedia(el);
    } else {
      observer.observe(el);
    }
  }
}

export function isMobileDevice() {
  return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || "");
}

export function canUseWebShare() {
  return Boolean(navigator && navigator.share);
}

async function blobToPngBlob(blob) {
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
  return await new Promise((resolve, reject) => {
    canvas.toBlob((out) => (out ? resolve(out) : reject(new Error("PNG conversion failed"))), "image/png");
  });
}

export async function copyImageToClipboard(item) {
  if (!item.url) throw new Error("Media URL missing");
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
    throw new Error("Clipboard image copy is not supported in this browser");
  }
  // Keep Promise inside ClipboardItem so Safari preserves the user gesture
  const pngPromise = fetchCachedMediaBlob(item.mediaKey, item.url).then(({ blob }) => blobToPngBlob(blob));
  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
}

export async function shareReactionFile(item) {
  if (!item.url || !canUseWebShare()) return false;
  const { blob } = await fetchCachedMediaBlob(item.mediaKey, item.url);
  const file = new File([blob], item.fileName || "reaction", {
    type: item.mimeType || blob.type || "application/octet-stream",
  });
  if (navigator.canShare && !navigator.canShare({ files: [file] })) return false;
  await navigator.share({ files: [file] });
  return true;
}

export async function downloadReactionFile(item) {
  if (!item.url) throw new Error("Media URL missing");
  const { blob } = await fetchCachedMediaBlob(item.mediaKey, item.url);
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = item.fileName || "reaction";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
}

export async function performPrimaryAction(item) {
  const mobile = isMobileDevice();
  if (item.mediaType === "image") {
    try {
      await copyImageToClipboard(item);
      return "copied";
    } catch {
      if (mobile) {
        const shared = await shareReactionFile(item);
        if (shared) return "shared";
      }
      await downloadReactionFile(item);
      return "downloaded";
    }
  }
  if (mobile) {
    const shared = await shareReactionFile(item);
    if (shared) return "shared";
  }
  await downloadReactionFile(item);
  return "downloaded";
}

export async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  const bytes = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export async function generateGifThumbnail(file, maxDimension = 360) {
  if (typeof createImageBitmap === "undefined") return null;
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(file);
    if (bitmap.width <= 0 || bitmap.height <= 0) return null;
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);

    const toBlob = (mime) => new Promise((res) => canvas.toBlob((b) => res(b), mime, 0.82));
    const webp = await toBlob("image/webp");
    if (webp && webp.type === "image/webp" && webp.size > 0) {
      return { blob: webp, mimeType: "image/webp" };
    }
    const jpeg = await toBlob("image/jpeg");
    if (jpeg && jpeg.size > 0) {
      return { blob: jpeg, mimeType: "image/jpeg" };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (bitmap) bitmap.close();
  }
}
