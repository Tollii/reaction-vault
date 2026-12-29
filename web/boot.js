// Reaction Vault — Minimal blood-web host adapter (media, uploads, drag-drop, modal focus, Space loupe)
import { mountWasm } from "./blood-dom.min.js";
import {
  canUseWebShare,
  clearMediaCache,
  copyImageToClipboard,
  copyMediaLink,
  downloadReactionFile,
  evictCachedMedia,
  extractImportableUrl,
  generateThumbnail,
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
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|avif|bmp|heic|heif)$/.test(name)) return "image";
  if (mime.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/.test(name)) return "video";
  return null;
}

function friendlyError(err, fallback) {
  const raw = String(err?.message || "").trim();
  if (!raw || /TypeError|ReferenceError|SyntaxError|undefined|null/i.test(raw)) return fallback;
  return raw.length > 140 ? fallback : raw;
}

function recordUsed(id) {
  fetch(`/api/reactions/${encodeURIComponent(id)}/used`, { method: "POST", credentials: "same-origin" }).catch(() => {});
}

function isEditableEl(el) {
  if (!el) return false;
  const tag = (el.tagName || "").toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable;
}

/** Chrome's "Copy image" puts a still PNG on the clipboard, with the original GIF's address beside it. */
function gifUrlFromClipboard(data) {
  const src = new DOMParser().parseFromString(data?.getData("text/html") || "", "text/html").querySelector("img[src]")?.getAttribute("src");
  if (!src || !URL.canParse(src)) return null;
  const url = new URL(src);
  return /^https?:$/.test(url.protocol) && /\.gif$/i.test(url.pathname) ? url.href : null;
}

function isInteractiveNonFrame(el) {
  if (!el || !(el instanceof Element)) return false;
  if (el.classList.contains("rv-frame")) return false;
  return Boolean(el.closest('button, a, input, textarea, select, [role="button"], [role="switch"], [role="tab"], [role="radio"]'));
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
  let savedFocus = null;
  let modalOpen = false;
  let loupeHeld = false;
  let pendingDeleteId = "";
  let lastGridCols = 0;

  const sendPort = (event, data = "") => {
    if (app) app.notify(HOST_PORT, 0, `root\n${event}\n${typeof data === "string" ? data : JSON.stringify(data)}`);
  };

  function reportGridCols() {
    const grid = root.querySelector(".rv-grid");
    if (!grid) return;
    const cols = Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length);
    if (cols !== lastGridCols) {
      lastGridCols = cols;
      sendPort("grid:cols", String(cols));
    }
  }

  let hydrateQueued = false;
  const scheduleHydrate = () => {
    if (hydrateQueued) return;
    hydrateQueued = true;
    queueMicrotask(() => {
      hydrateQueued = false;
      hydrateMediaElements(root);
      syncModalState();
      reportGridCols();
    });
  };

  function syncModalState() {
    const dialog = root.querySelector('[role="dialog"], .rv-loupe');
    const isNowOpen = Boolean(dialog);
    if (isNowOpen && !modalOpen) {
      savedFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      document.body.style.overflow = "hidden";
      document.body.classList.add("rv-modal-open");
      modalOpen = true;
      if (dialog.getAttribute("role") === "dialog") {
        // Prefer explicit [data-autofocus] first so Add modal focuses URL input instead of Close
        const auto =
          dialog.querySelector("[data-autofocus]") ||
          dialog.querySelector("input:not([disabled]), textarea:not([disabled]), button:not([disabled])");
        if (auto instanceof HTMLElement) auto.focus({ preventScroll: true });
        else if (dialog instanceof HTMLElement) { dialog.tabIndex = -1; dialog.focus({ preventScroll: true }); }
      }
    } else if (!isNowOpen && modalOpen) {
      document.body.style.overflow = "";
      document.body.classList.remove("rv-modal-open");
      modalOpen = false;
      if (savedFocus && savedFocus.isConnected) {
        savedFocus.focus({ preventScroll: true });
      }
      savedFocus = null;
    }
  }

  new MutationObserver(scheduleHydrate).observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-media-key", "data-media-url", "data-poster-key", "data-poster-url"],
  });

  window.addEventListener("resize", reportGridCols, { passive: true });
  window.addEventListener("online", () => sendPort("net:online"));

  // Flush any pending undoable delete if the user reloads or closes the tab during the 5s window
  const flushPendingDelete = () => {
    if (!pendingDeleteId) return;
    const id = pendingDeleteId;
    pendingDeleteId = "";
    fetch(`/api/reactions/${encodeURIComponent(id)}`, {
      method: "DELETE",
      credentials: "same-origin",
      keepalive: true,
    }).catch(() => {});
  };
  window.addEventListener("pagehide", flushPendingDelete);

  async function runMediaOp(kind, item, fromDetail = false) {
    try {
      const res = kind === "primary"
        ? await performPrimaryAction(item)
        : kind === "copy"
          ? await copyImageToClipboard(item)
          : kind === "link"
            ? await copyMediaLink(item)
            : kind === "share"
              ? await shareReactionFile(item)
              : await downloadReactionFile(item);

      if (res.kind === "cancelled") {
        sendPort("action:feedback", { id: item.id, busy: false, label: "", toastMsg: "", toastTone: "info", fromDetail });
        return;
      }
      if (res.kind === "ready") {
        sendPort("action:feedback", { id: item.id, busy: false, label: "", toastMsg: res.message, toastTone: "info", fromDetail });
        return;
      }
      if (res.kind === "unsupported") {
        await downloadReactionFile(item);
        recordUsed(item.id);
        sendPort("action:feedback", { id: item.id, busy: false, label: "Saved", toastMsg: "", toastTone: "success", fromDetail });
        return;
      }
      recordUsed(item.id);
      const label = { link: "Link copied", copied: "Copied", shared: "Shared" }[res.kind] || "Saved";
      // Card clicks use the exposure flash + pencil tick (no redundant corner toast);
      // Link copy from card shows a brief toast since there's no flash on link copy;
      // Detail lightbox updates its own button label directly.
      const toastMsg = !fromDetail && kind === "link" ? res.message || "" : "";
      sendPort("action:feedback", { id: item.id, busy: false, label, toastMsg, toastTone: "success", fromDetail, opKind: kind });
    } catch (err) {
      sendPort("action:feedback", {
        id: item.id,
        busy: false,
        label: "",
        toastMsg: friendlyError(err, "Could not complete that action."),
        toastTone: "error",
        fromDetail,
      });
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
    let uploaded = 0, duplicates = 0, completed = 0;
    let firstError = "";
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

      for (const item of hashed) {
        if (seen.has(item.hash)) {
          duplicates++;
        } else {
          seen.add(item.hash);
          try {
            const form = new FormData();
            form.append("file", item.file, item.file.name || "reaction");
            form.append("userNotes", opts.notes || "");
            form.append("sfw", opts.sfw === false ? "false" : "true");
            if (item.mediaType !== "image") {
              const thumb = await generateThumbnail(item.file, item.mediaType);
              if (thumb) form.append("thumbnail", thumb, "thumb");
            }
            const res = await fetch("/api/reactions/upload", { method: "POST", credentials: "same-origin", body: form });
            if (!res.ok) {
              const errBody = await res.json().catch(() => ({}));
              throw new Error(errBody.error || `Upload failed (${res.status})`);
            }
            const out = await res.json();
            if (out?.kind === "duplicate") duplicates++;
            else uploaded++;
          } catch (itemErr) {
            if (!firstError) firstError = friendlyError(itemErr, "Some files could not be uploaded.");
          }
        }
        completed++;
        sendPort("upload:progress", { active: true, completed, total: hashed.length });
      }
      sendPort("upload:done", { uploaded, duplicates, skipped, trigger, error: firstError });
    } catch (err) {
      sendPort("upload:done", {
        uploaded,
        duplicates,
        skipped,
        trigger,
        error: friendlyError(err, "Upload failed. Please try again."),
      });
    }
  }

  async function pasteFiles(files, gifUrl) {
    if (gifUrl) {
      sendPort("upload:progress", { active: true, completed: 0, total: 1 });
      try {
        const res = await fetch("/api/import/x", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: gifUrl }),
        });
        if (res.ok) {
          const out = await res.json();
          sendPort("upload:done", { uploaded: out.importedCount, duplicates: out.duplicateCount, skipped: 0, trigger: "paste", error: "" });
          return;
        }
      } catch {
        // The still on the clipboard is better than nothing
      }
    }
    await uploadFiles(files, { notes: "", sfw: true }, "paste");
  }

  root.addEventListener("bw-port", (e) => {
    const raw = String(e.detail || "");
    const nl = raw.indexOf("\n");
    const cmd = nl < 0 ? raw : raw.slice(0, nl);
    const data = nl < 0 ? "" : raw.slice(nl + 1);

    if (cmd === "theme:meta") {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", data === "dark" ? "#090909" : "#EFF2F5");
    } else if (cmd === "nav:href") {
      window.location.href = data;
    } else if (cmd === "delete:pending") {
      pendingDeleteId = data;
    } else if (cmd === "delete:clear") {
      if (!data || pendingDeleteId === data) pendingDeleteId = "";
    } else if (cmd === "media:primary" || cmd === "media:copy" || cmd === "media:link" || cmd === "media:share" || cmd === "media:download") {
      void runMediaOp(cmd.slice(6), JSON.parse(data), false);
    } else if (cmd === "detail:copy" || cmd === "detail:link" || cmd === "detail:share" || cmd === "detail:download") {
      void runMediaOp(cmd.slice(7), JSON.parse(data), true);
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
    } else if (cmd === "clipboard:read") {
      if (!navigator.clipboard?.readText) {
        sendPort("clipboard:text", "");
        return;
      }
      navigator.clipboard.readText()
        .then((t) => sendPort("clipboard:text", t || ""))
        .catch(() => sendPort("clipboard:text", ""));
    } else if (cmd === "scroll:card") {
      requestAnimationFrame(() => {
        const el = root.querySelector(`[data-card-id="${CSS.escape(data)}"]`);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    } else if (cmd === "grid:focus") {
      requestAnimationFrame(() => {
        const el = root.querySelector(`[data-card-slot="${CSS.escape(data)}"] .rv-frame`);
        if (el instanceof HTMLElement) {
          el.focus({ preventScroll: false });
          el.closest(".rv-card")?.scrollIntoView({ block: "nearest" });
        }
      });
    }
  });

  // Drag reaction cards OUT to chat apps
  root.addEventListener("dragstart", (e) => {
    const card = e.target instanceof Element ? e.target.closest("[data-drag-url]") : null;
    if (!card || !e.dataTransfer) return;
    const url = card.getAttribute("data-drag-url") || "";
    const mime = card.getAttribute("data-drag-mime") || "image/png";
    const name = card.getAttribute("data-drag-name") || "reaction.png";
    if (!url) return;
    e.dataTransfer.effectAllowed = "copy";
    e.dataTransfer.setData("text/uri-list", url);
    e.dataTransfer.setData("text/plain", url);
    e.dataTransfer.setData("DownloadURL", `${mime}:${name}:${url}`);
  });

  // Modal focus trap + Cmd/Ctrl+K + targeted Spacebar loupe (never breaks buttons or scrolling!)
  window.addEventListener("keydown", (e) => {
    if (e.key === "Tab" && modalOpen) {
      const dialog = root.querySelector('[role="dialog"]');
      if (dialog) {
        const focusables = Array.from(dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'));
        if (focusables.length > 0) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      sendPort("shortcut:search", "");
      return;
    }

    if (e.code === "Space" && !e.repeat && !modalOpen && !isEditableEl(document.activeElement)) {
      // Never hijack Space when a non-frame button, switch, tab, or link is focused
      if (isInteractiveNonFrame(document.activeElement)) return;
      // Hover wins over previously focused frame; otherwise require a focused .rv-frame
      const hoveredCard = root.querySelector(".rv-card:hover");
      const focusedFrame = document.activeElement instanceof Element && document.activeElement.classList.contains("rv-frame")
        ? document.activeElement.closest("[data-card-id]")
        : null;
      const targetId = hoveredCard?.getAttribute("data-card-id") || focusedFrame?.getAttribute("data-card-id") || "";
      if (!targetId) return;
      e.preventDefault();
      loupeHeld = true;
      sendPort("loupe:open", targetId);
    }
  });

  window.addEventListener("keyup", (e) => {
    if (e.code === "Space" && loupeHeld) {
      loupeHeld = false;
      sendPort("loupe:close", "");
    }
  });
  window.addEventListener("blur", () => {
    if (loupeHeld) {
      loupeHeld = false;
      sendPort("loupe:close", "");
    }
  });

  // Global drag-and-drop: ONLY files or URI lists (never show drop overlay for plain selected text)
  const hasDroppablePayload = (dt) =>
    Boolean(dt?.types && (dt.types.includes("Files") || dt.types.includes("text/uri-list")));

  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (e.target instanceof Element && e.target.closest("[data-drag-url]")) return;
    if (!hasDroppablePayload(e.dataTransfer)) return;
    e.preventDefault();
    if (++dragDepth === 1) sendPort("drag:state", "1");
  });
  window.addEventListener("dragover", (e) => {
    if (hasDroppablePayload(e.dataTransfer)) e.preventDefault();
  });
  window.addEventListener("dragleave", (e) => {
    if (!hasDroppablePayload(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) sendPort("drag:state", "0");
  });
  window.addEventListener("drop", (e) => {
    dragDepth = 0;
    sendPort("drag:state", "0");
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      void uploadFiles(e.dataTransfer.files, { notes: "", sfw: true }, "drop");
      return;
    }
    const rawLink = e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain") || "";
    const url = extractImportableUrl(rawLink);
    if (url) {
      e.preventDefault();
      sendPort("paste:url", url);
    }
  });

  // Global paste (files, X/fxtwitter/vxtwitter links anywhere in text, or direct media URLs)
  window.addEventListener("paste", (e) => {
    const files = Array.from(e.clipboardData?.files || []);
    const text = e.clipboardData?.getData("text/plain") || "";
    // A text field only wants text, so an image pasted while searching is still an upload
    if (isEditableEl(document.activeElement) && (text || files.length === 0)) return;
    if (files.length > 0) {
      e.preventDefault();
      void pasteFiles(files, gifUrlFromClipboard(e.clipboardData));
      return;
    }
    const url = extractImportableUrl(text);
    if (url) {
      e.preventDefault();
      sendPort("paste:url", url);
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
