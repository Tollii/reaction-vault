// Thin Cloudflare Worker API + Session Auth client adapter (zero npm dependencies)

import { generateGifThumbnail, sha256Hex } from "../media/browser.js";

function detectMediaType(file) {
  const mime = (file.type || "").toLowerCase();
  const name = (file.name || "").toLowerCase();
  if (mime === "image/gif" || name.endsWith(".gif")) return "gif";
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|avif|bmp)$/.test(name)) return "image";
  if (mime.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/.test(name)) return "video";
  return null;
}

export function createApiClient(callbacks) {
  let pollTimer = null;

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  async function requestJson(url, opts = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      ...opts,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      if (res.status === 401 && !url.startsWith("/api/auth/") && url !== "/api/me") {
        stopPolling();
        callbacks.onAuthState("unauthenticated");
      }
      throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    return data;
  }

  async function refreshAll() {
    const [reactions, settings] = await Promise.all([
      requestJson("/api/reactions"),
      requestJson("/api/settings"),
    ]);
    callbacks.onReactions(reactions || []);
    callbacks.onSettings(settings || null);

    // Poll every 2.5s only while background AI indexing is active on any item
    stopPolling();
    if (Array.isArray(reactions) && reactions.some((r) => r.status === "indexing")) {
      pollTimer = setTimeout(() => {
        void refreshAll().catch(() => {});
      }, 2500);
    }
  }

  async function init() {
    const url = new URL(window.location.href);
    const authErr = url.searchParams.get("auth_error");
    if (authErr) {
      url.searchParams.delete("auth_error");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }

    try {
      const me = await requestJson("/api/me");
      if (me && me.user) {
        callbacks.onUser(me.user);
        callbacks.onAuthState("authenticated");
        await refreshAll();
        return;
      }
    } catch {
      // fall through to unauthenticated
    }

    callbacks.onAuthState("unauthenticated");
    if (authErr) callbacks.onAuthError(authErr);
  }

  async function signInPassword({ email, password, flow }) {
    try {
      await requestJson("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, flow }),
      });
      await init();
    } catch (err) {
      callbacks.onAuthError(err instanceof Error ? err.message : String(err));
    }
  }

  function signInGoogle() {
    window.location.href = "/api/auth/google";
  }

  async function signOut() {
    stopPolling();
    try {
      await requestJson("/api/auth/signout", { method: "POST" });
    } catch {}
    callbacks.onAuthState("unauthenticated");
  }

  async function mutate(path, args = {}) {
    let result = null;
    if (path === "reactions:update") {
      result = await requestJson(`/api/reactions/${encodeURIComponent(args.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
    } else if (path === "reactions:markUsed") {
      result = await requestJson(`/api/reactions/${encodeURIComponent(args.id)}/used`, { method: "POST" });
    } else if (path === "reactions:remove") {
      result = await requestJson(`/api/reactions/${encodeURIComponent(args.id)}`, { method: "DELETE" });
    } else if (path === "reactions:triggerReindex") {
      result = await requestJson(`/api/reactions/${encodeURIComponent(args.id)}/reindex`, { method: "POST" });
    } else if (path === "reactions:triggerReindexMissing") {
      result = await requestJson("/api/reactions/reindex-missing", { method: "POST" });
    } else if (path === "settings:ensureIngestToken") {
      result = await requestJson("/api/settings/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rotate: Boolean(args.rotate) }),
      });
    } else {
      throw new Error(`Unknown mutation: ${path}`);
    }
    void refreshAll().catch(() => {});
    return result;
  }

  async function action(path, args = {}) {
    if (path === "ai:semanticSearch") {
      return await requestJson("/api/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
    }
    if (path === "importer:importFromXUrl") {
      const res = await requestJson("/api/import/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      void refreshAll().catch(() => {});
      return res;
    }
    throw new Error(`Unknown action: ${path}`);
  }

  async function uploadFiles(files, options = {}) {
    const valid = [];
    for (const file of files) {
      if (!file || file.size === 0) continue;
      const mediaType = detectMediaType(file);
      if (mediaType) valid.push({ file, mediaType });
    }
    const skipped = files.length - valid.length;
    if (valid.length === 0) return { uploaded: 0, duplicates: 0, skipped };

    let completed = 0;
    const total = valid.length;
    const emitProgress = () => callbacks.onUploadProgress({ active: true, completed, total });
    emitProgress();

    const seenHashes = new Set();
    const candidates = [];
    let duplicates = 0;

    for (const { file, mediaType } of valid) {
      const mimeType =
        file.type ||
        (mediaType === "gif" ? "image/gif" : mediaType === "video" ? "video/mp4" : "image/png");
      const contentHash = await sha256Hex(await file.arrayBuffer());
      if (seenHashes.has(contentHash)) {
        duplicates++;
        completed++;
        emitProgress();
        continue;
      }
      seenHashes.add(contentHash);
      candidates.push({ file, mediaType, mimeType, contentHash });
    }

    const existing =
      candidates.length > 0
        ? await requestJson("/api/reactions/check-hashes", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ hashes: candidates.map((c) => c.contentHash) }),
          })
        : [];
    const existingSet = new Set((existing || []).map((m) => m.contentHash));

    const toUpload = [];
    for (const c of candidates) {
      if (existingSet.has(c.contentHash)) {
        duplicates++;
        completed++;
        emitProgress();
      } else {
        toUpload.push(c);
      }
    }

    let uploaded = 0;
    let cursor = 0;
    const worker = async () => {
      while (cursor < toUpload.length) {
        const item = toUpload[cursor++];
        try {
          const form = new FormData();
          form.append("file", item.file, item.file.name);
          form.append("contentHash", item.contentHash);
          form.append("mediaType", item.mediaType);
          form.append("mimeType", item.mimeType);
          form.append("fileName", item.file.name);
          form.append("sfw", options.sfw === false ? "false" : "true");
          if (options.notes) form.append("userNotes", options.notes);

          if (item.mediaType === "gif" && item.mimeType === "image/gif") {
            const thumb = await generateGifThumbnail(item.file).catch(() => null);
            if (thumb) {
              form.append("thumbnail", thumb.blob, "thumb.webp");
            }
          }

          const outcome = await requestJson("/api/reactions/upload", {
            method: "POST",
            body: form,
          });
          if (outcome && outcome.kind === "duplicate") duplicates++;
          else uploaded++;
        } finally {
          completed++;
          emitProgress();
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(4, toUpload.length) }, () => worker()));
    callbacks.onUploadProgress({ active: false, completed: 0, total: 0 });
    void refreshAll().catch(() => {});
    return { uploaded, duplicates, skipped };
  }

  return {
    init,
    mutation: mutate,
    action,
    signInPassword,
    signInGoogle,
    signOut,
    uploadFiles,
  };
}
