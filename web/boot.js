// Reaction Vault — Minimal blood-web host adapter (media, uploads, drag-drop, OAuth nav)
import { mountWasm } from "./blood-dom.min.js";
import {
  canUseWebShare,
  clearMediaCache,
  copyImageToClipboard,
  downloadReactionFile,
  evictCachedMedia,
  generateGifThumbnail,
  hydrateMediaElements,
  isMobileDevice,
  performPrimaryAction,
  sha256Hex,
  shareReactionFile,
} from "./lib/media/browser.js";

const HOST_PORT = 20;
const WORK_MODE_KEY = "reaction-vault:work-mode";
const THEME_KEY = "reaction-vault:theme";

function readStorage(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}

function detectMediaType(file) {
  const mime = (file.type || "").toLowerCase();
  const name = (file.name || "").toLowerCase();
  if (mime === "image/gif" || name.endsWith(".gif")) return "gif";
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|avif|bmp)$/.test(name)) return "image";
  if (mime.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/.test(name)) return "video";
  return null;
}

function recordUsed(id) {
  fetch(`/api/reactions/${encodeURIComponent(id)}/used`, { method: "POST", credentials: "same-origin" }).catch(() => {});
}

async function boot() {
  const root = document.getElementById("root");
  if (!root) throw new Error("#root not found");

  const loc = new URL(window.location.href);
  const authError = loc.searchParams.get("auth_error") || "";
  if (authError) loc.searchParams.delete("auth_error");

  const initConfig = {
    siteUrl: loc.origin,
    pathname: loc.pathname,
    search: loc.search,
    authError,
    workMode: readStorage(WORK_MODE_KEY, "0") === "1",
    theme: readStorage(THEME_KEY, "auto"),
    darkSystem: window.matchMedia("(prefers-color-scheme: dark)").matches,
    mobile: isMobileDevice(),
    canShare: canUseWebShare(),
  };

  let app = null;
  const sendPort = (event, data = "") => {
    if (app) app.notify(HOST_PORT, 0, `root\n${event}\n${typeof data === "string" ? data : JSON.stringify(data)}`);
  };

  let hydrateQueued = false;
  const scheduleHydrate = () => {
    if (hydrateQueued) return;
    hydrateQueued = true;
    queueMicrotask(() => {
      hydrateQueued = false;
      hydrateMediaElements(root);
    });
  };
  new MutationObserver(scheduleHydrate).observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-media-key", "data-media-url", "data-poster-key", "data-poster-url"],
  });

  async function runMediaOp(kind, item) {
    try {
      const res = kind === "primary"
        ? await performPrimaryAction(item)
        : kind === "copy"
          ? await copyImageToClipboard(item)
          : kind === "share"
            ? await shareReactionFile(item)
            : await downloadReactionFile(item);
      if (res.kind !== "cancelled") recordUsed(item.id);
      const label = res.kind === "copied" ? "Copied" : res.kind === "shared" ? "Shared" : res.kind === "downloaded" ? "Saved" : "";
      sendPort("action:feedback", { id: item.id, busy: false, label, toastMsg: res.message || "", toastTone: "success" });
    } catch (err) {
      sendPort("action:feedback", { id: item.id, busy: false, label: "", toastMsg: err?.message || "Action failed.", toastTone: "error" });
    }
  }

  async function uploadFiles(rawFiles, opts, trigger) {
    const supported = [];
    let skipped = 0;
    for (const file of Array.from(rawFiles || [])) {
      const mediaType = detectMediaType(file);
      if (mediaType) supported.push({ file, mediaType });
      else skipped++;
    }
    if (supported.length === 0) {
      sendPort("upload:done", { uploaded: 0, duplicates: 0, skipped, trigger, error: "" });
      return;
    }

    sendPort("upload:progress", { active: true, completed: 0, total: supported.length });
    try {
      const hashed = await Promise.all(supported.map(async (it) => ({ ...it, hash: await sha256Hex(await it.file.arrayBuffer()) })));
      const dupRes = await fetch("/api/reactions/check-hashes", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hashes: hashed.map((h) => h.hash) }),
      });
      const existing = dupRes.ok ? await dupRes.json() : [];
      const seen = new Set((existing || []).map((e) => e.contentHash));

      let uploaded = 0, duplicates = 0, completed = 0;
      for (const item of hashed) {
        if (seen.has(item.hash)) {
          duplicates++;
        } else {
          seen.add(item.hash);
          const form = new FormData();
          form.append("file", item.file, item.file.name || "reaction");
          form.append("mediaType", item.mediaType);
          form.append("mimeType", item.file.type || (item.mediaType === "gif" ? "image/gif" : "image/png"));
          form.append("contentHash", item.hash);
          form.append("fileName", item.file.name || "");
          form.append("userNotes", opts.notes || "");
          form.append("sfw", opts.sfw === false ? "false" : "true");
          if (item.mediaType === "gif") {
            const thumb = await generateGifThumbnail(item.file);
            if (thumb) form.append("thumbnail", thumb, "thumb.webp");
          }
          const res = await fetch("/api/reactions/upload", { method: "POST", credentials: "same-origin", body: form });
          if (!res.ok) {
            const errBody = await res.json().catch(() => ({}));
            throw new Error(errBody.error || `Upload failed (${res.status})`);
          }
          const out = await res.json();
          if (out?.kind === "duplicate") duplicates++;
          else uploaded++;
        }
        completed++;
        sendPort("upload:progress", { active: true, completed, total: hashed.length });
      }
      sendPort("upload:done", { uploaded, duplicates, skipped, trigger, error: "" });
    } catch (err) {
      sendPort("upload:done", { uploaded: 0, duplicates: 0, skipped, trigger, error: err?.message || "Upload failed." });
    }
  }

  root.addEventListener("bw-port", (e) => {
    const raw = String(e.detail || "");
    const nl = raw.indexOf("\n");
    const cmd = nl < 0 ? raw : raw.slice(0, nl);
    const data = nl < 0 ? "" : raw.slice(nl + 1);

    if (cmd === "theme:meta") {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", data === "dark" ? "#090909" : "#F5F4F1");
    } else if (cmd === "nav:href") {
      window.location.href = data;
    } else if (cmd === "media:primary" || cmd === "media:copy" || cmd === "media:share" || cmd === "media:download") {
      void runMediaOp(cmd.slice(6), JSON.parse(data));
    } else if (cmd === "media:evict") {
      void evictCachedMedia(data);
    } else if (cmd === "media:clear") {
      void clearMediaCache();
    } else if (cmd === "video:play" || cmd === "video:pause") {
      const v = root.querySelector(`video[data-vid-id="${CSS.escape(data)}"]`);
      if (v) {
        if (cmd === "video:play") void v.play().catch(() => {});
        else { v.pause(); v.currentTime = 0; }
      }
    } else if (cmd === "upload:pick") {
      const opts = JSON.parse(data || "{}");
      const inp = document.createElement("input");
      inp.type = "file";
      inp.multiple = true;
      inp.accept = "image/*,video/*,.gif";
      inp.onchange = () => {
        if (inp.files && inp.files.length > 0) void uploadFiles(inp.files, opts, "modal");
      };
      inp.click();
    } else if (cmd === "confirm:delete") {
      if (window.confirm("Delete this reaction permanently? This removes the file from storage too.")) {
        sendPort("delete:confirmed", data);
      }
    }
  });

  // Global drag-and-drop and clipboard paste (files or X links)
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    if (++dragDepth === 1) sendPort("drag:state", "1");
  });
  window.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
  });
  window.addEventListener("dragleave", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) sendPort("drag:state", "0");
  });
  window.addEventListener("drop", (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    dragDepth = 0;
    sendPort("drag:state", "0");
    void uploadFiles(e.dataTransfer.files, { notes: "", sfw: true }, "drop");
  });
  window.addEventListener("paste", (e) => {
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") return;
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length > 0) {
      e.preventDefault();
      void uploadFiles(files, { notes: "", sfw: true }, "paste");
      return;
    }
    const text = (e.clipboardData?.getData("text/plain") || "").trim();
    if (/^https?:\/\/(www\.|mobile\.)?(x\.com|twitter\.com)\//i.test(text)) {
      e.preventDefault();
      sendPort("paste:x", text);
    }
  });

  app = await mountWasm("/assets/vault.wasm", root, { state: JSON.stringify(initConfig) });
  scheduleHydrate();
}

boot().catch((err) => {
  const root = document.getElementById("root");
  if (root) {
    root.innerHTML = `<div style="padding:2rem;font-family:system-ui;color:#f87171">Failed to boot Reaction Vault WASM: ${String(err)}</div>`;
  }
});
