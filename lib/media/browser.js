// Browser Media Adapter: CacheStorage LRU, ObjectURL leases, Clipboard PNG/Link, Web Share, GIF Thumbnails, SHA-256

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
    if (!res.ok) throw new Error(`Could not load media (${res.status})`);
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

// Mark non-square frames with data-fit="contain" so captions on wide/tall memes are never cropped
function applyFrameFit(el) {
  if (!el || !el.classList?.contains("rv-media")) return;
  const w = el.tagName === "IMG" ? el.naturalWidth : el.videoWidth;
  const h = el.tagName === "IMG" ? el.naturalHeight : el.videoHeight;
  if (!w || !h) return;
  const ratio = w / h;
  el.dataset.fit = ratio < 0.8 || ratio > 1.25 ? "contain" : "cover";
}

function attachFitListener(el) {
  if (!el || el.__fitBound) return;
  el.__fitBound = true;
  if (el.tagName === "IMG") {
    el.addEventListener("load", () => applyFrameFit(el));
    if (el.complete && el.naturalWidth > 0) applyFrameFit(el);
  } else if (el.tagName === "VIDEO") {
    el.addEventListener("loadedmetadata", () => applyFrameFit(el));
    if (el.videoWidth > 0) applyFrameFit(el);
  }
}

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
  attachFitListener(el);
  if (el.tagName === "IMG") {
    const key = el.getAttribute("data-media-key");
    const url = el.getAttribute("data-media-url");
    if (!key || !url || el.__loadedKey === key) return;
    el.__loadedKey = key;

    const cached = objectUrls.get(key);
    if (cached) {
      el.src = cached.url;
      applyFrameFit(el);
      return;
    }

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
  for (const el of root.querySelectorAll("video.rv-media")) {
    attachFitListener(el);
  }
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

export function extractImportableUrl(rawText) {
  const text = String(rawText || "");
  const matches = text.match(/https?:\/\/[^\s"'<>]+/gi);
  if (!matches) return null;
  for (const candidate of matches) {
    const cleaned = candidate.replace(/[),.;!?]+$/, "");
    if (/^https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com)\//i.test(cleaned)) {
      return cleaned;
    }
    if (/\.(?:png|jpe?g|gif|webp|avif|mp4|webm|mov)(?:\?.*)?$/i.test(cleaned)) {
      return cleaned;
    }
  }
  // Any other link counts only when it is all that was pasted or dropped
  const whole = text.trim();
  return whole === matches[0] ? whole : null;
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
    throw new Error("Could not initialize image canvas.");
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return await new Promise((resolve, reject) => {
    canvas.toBlob((out) => (out ? resolve(out) : reject(new Error("Could not convert image to PNG."))), "image/png");
  });
}

export async function copyImageToClipboard(item) {
  if (!item?.url) throw new Error("Media file is unavailable.");
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
    throw new Error("Image clipboard copy isn't supported in this browser.");
  }
  // Keep Promise inside ClipboardItem so Safari preserves the user gesture
  const pngPromise = fetchCachedMediaBlob(item.mediaKey, item.url).then(({ blob }) => blobToPngBlob(blob));
  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
  return { kind: "copied", message: "Copied image to clipboard." };
}

export async function copyMediaLink(item) {
  if (!item?.url) throw new Error("Media link is unavailable.");
  if (!navigator.clipboard?.writeText) {
    throw new Error("Clipboard write isn't supported in this browser.");
  }
  await navigator.clipboard.writeText(item.url);
  return { kind: "link", message: "Copied link." };
}

export async function shareReactionFile(item) {
  if (!item?.url || !canUseWebShare()) {
    return { kind: "unsupported", message: "" };
  }
  const { blob } = await fetchCachedMediaBlob(item.mediaKey, item.url);
  const file = new File([blob], item.fileName || "reaction", {
    type: item.mimeType || blob.type || "application/octet-stream",
  });
  if (navigator.canShare && !navigator.canShare({ files: [file] })) {
    return { kind: "unsupported", message: "" };
  }
  try {
    await navigator.share({ files: [file] });
    return { kind: "shared", message: "Shared reaction." };
  } catch (err) {
    if (err && (err.name === "AbortError" || /cancel|abort/i.test(String(err.message || "")))) {
      return { kind: "cancelled", message: "" };
    }
    // The download outlasted the tap. The file is cached now, so a second tap shares at once.
    if (err?.name === "NotAllowedError") return { kind: "ready", message: "Ready. Tap again to share." };
    throw new Error("Could not share this reaction.");
  }
}

export async function downloadReactionFile(item) {
  if (!item?.url) throw new Error("Media file is unavailable.");
  const { blob } = await fetchCachedMediaBlob(item.mediaKey, item.url);
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = item.fileName || "reaction";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
  return { kind: "downloaded", message: `Saved ${item.fileName || "reaction"}.` };
}

// Images are copied, since they paste straight into chat. The clipboard can't hold GIFs or videos,
// so those are shared on a phone and copied as a link, which chat apps unfurl, on a computer.
export async function performPrimaryAction(item) {
  const mobile = isMobileDevice();
  try {
    if (item.mediaType === "image") return await copyImageToClipboard(item);
    if (!mobile) return await copyMediaLink(item);
  } catch {
    // Clipboard blocked: fall through to a way that always works
  }
  if (mobile) {
    const shared = await shareReactionFile(item);
    if (shared.kind !== "unsupported") return shared;
  }
  return await downloadReactionFile(item);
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

// A frame a moment into the clip: the first frame of a video is often black.
async function grabVideoFrame(file, paint) {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const once = (event) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), 8000);
      video.addEventListener(event, () => { clearTimeout(timer); resolve(); }, { once: true });
      video.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Unreadable video")); }, { once: true });
    });
  try {
    const loaded = once("loadeddata");
    video.src = url;
    await loaded;
    const seeked = once("seeked");
    video.currentTime = Number.isFinite(video.duration) ? Math.min(1, video.duration / 3) : 0.1;
    await seeked;
    return await paint(video, video.videoWidth, video.videoHeight);
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

async function paintThumbnail(source, srcWidth, srcHeight, maxDimension) {
  if (!srcWidth || !srcHeight) return null;
  const scale = Math.min(1, maxDimension / Math.max(srcWidth, srcHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(srcWidth * scale));
  canvas.height = Math.max(1, Math.round(srcHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const toBlob = (mime) => new Promise((resolve) => canvas.toBlob(resolve, mime, 0.82));
  const webp = await toBlob("image/webp");
  return webp?.type === "image/webp" ? webp : await toBlob("image/jpeg");
}

// Still thumbnail for GIFs and videos. Video stills are larger because AI tagging reads them.
export async function generateThumbnail(file, mediaType) {
  try {
    if (mediaType === "video") {
      return await grabVideoFrame(file, (video, w, h) => paintThumbnail(video, w, h, 720));
    }
    const bitmap = await createImageBitmap(file);
    try {
      return await paintThumbnail(bitmap, bitmap.width, bitmap.height, 360);
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}
