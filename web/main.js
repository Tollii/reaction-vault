// Reaction Vault — Blood WebAssembly Application Bootstrap
import { createDomHost } from "./lib/dom/host.js";
import { createConvexAdapter } from "./lib/convex/transport.js";
import {
  canUseWebShare,
  clearMediaCache,
  copyImageToClipboard,
  downloadReactionFile,
  evictCachedMedia,
  hydrateMediaElements,
  isMobileDevice,
  performPrimaryAction,
  shareReactionFile,
} from "./lib/media/browser.js";

const enc = new TextEncoder();

// Host -> WASM message constants (mirrored from app/state.blood)
const HOST_AUTH_STATE = 1;
const HOST_REACTIONS_LIST = 2;
const HOST_USER_DATA = 3;
const HOST_SETTINGS_DATA = 4;
const HOST_SEARCH_TRIGGER = 5;
const HOST_SEARCH_RESULT = 6;
const HOST_AUTH_ERROR = 7;
const HOST_IMPORT_DONE = 8;
const HOST_IMPORT_ERROR = 9;
const HOST_UPLOAD_PROGRESS = 10;
const HOST_UPLOAD_DONE = 11;
const HOST_ACTION_FEEDBACK = 12;
const HOST_BADGE_CLEAR = 13;
const HOST_TOAST_DISMISS = 14;
const HOST_DRAG_STATE = 15;
const HOST_POPSTATE = 16;
const HOST_SHORTCUT_SLASH = 17;
const HOST_SHORTCUT_ESC = 18;
const HOST_PASTE_X_START = 19;
const HOST_MUTATION_RESULT = 20;
const HOST_LOAD_MORE_INTERSECT = 21;
const HOST_DELETE_CONFIRMED = 22;
const HOST_REINDEX_DONE = 23;
const HOST_TOKEN_DONE = 24;
const HOST_COPY_FEEDBACK = 25;

// WASM -> Host command constants (mirrored from lib/dom/lib.blood)
const CMD_REPLACE_URL = 1;
const CMD_SET_THEME = 2;
const CMD_SAVE_WORK_MODE = 3;
const CMD_FOCUS_SELECTOR = 4;
const CMD_BLUR_SELECTOR = 5;
const CMD_COPY_TEXT = 6;
const CMD_CONVEX_MUTATION = 8;
const CMD_CONVEX_ACTION = 9;
const CMD_AUTH_SIGNIN_PASSWORD = 10;
const CMD_AUTH_SIGNIN_GOOGLE = 11;
const CMD_AUTH_SIGNOUT = 12;
const CMD_MEDIA_PRIMARY = 13;
const CMD_MEDIA_COPY = 14;
const CMD_MEDIA_SHARE = 15;
const CMD_MEDIA_DOWNLOAD = 16;
const CMD_MEDIA_EVICT = 17;
const CMD_MEDIA_CLEAR_CACHE = 18;
const CMD_OPEN_FILE_PICKER = 19;
const CMD_CONFIRM_DELETE = 20;
const CMD_SCHEDULE_SEARCH = 21;
const CMD_CANCEL_SEARCH = 22;
const CMD_SCHEDULE_TOAST_DISMISS = 23;
const CMD_SCHEDULE_BADGE_CLEAR = 24;
const CMD_VIDEO_PLAY = 26;
const CMD_VIDEO_PAUSE = 27;
const CMD_COPY_FILENAME = 28;

const WORK_MODE_KEY = "reaction-vault:work-mode";
const THEME_KEY = "reaction-vault:theme";

function applyTheme(pref) {
  try {
    localStorage.setItem(THEME_KEY, pref);
  } catch {}
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = pref === "dark" || (pref === "auto" && prefersDark) ? "dark" : "light";
  document.documentElement.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", resolved === "dark" ? "#090909" : "#F5F4F1");
}

function readStorage(key, fallback) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

async function boot() {
  const root = document.getElementById("root");
  if (!root) throw new Error("#root not found");

  const rawCfgUrl = window.__RV_CONFIG__?.convexUrl || "";
  const convexUrl = rawCfgUrl === "__CONVEX_URL__" ? "" : rawCfgUrl.trim();

  // Stream-compile Blood WebAssembly module
  const wasmUrl = "/assets/vault.wasm";
  let instance;
  if (WebAssembly.instantiateStreaming) {
    try {
      const res = await WebAssembly.instantiateStreaming(fetch(wasmUrl), {});
      instance = res.instance;
    } catch {
      const buf = await (await fetch(wasmUrl)).arrayBuffer();
      instance = (await WebAssembly.instantiate(buf, {})).instance;
    }
  } else {
    const buf = await (await fetch(wasmUrl)).arrayBuffer();
    instance = (await WebAssembly.instantiate(buf, {})).instance;
  }

  const ex = instance.exports;
  if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();

  // Reusable scratch buffer for reading BVO1 frames without churn
  let outCap = 65536;
  let outPtr = ex.blood_alloc(outCap, 16) >>> 0;

  function allocString(str) {
    const bytes = enc.encode(str);
    if (bytes.length === 0) return { ptr: 0, len: 0 };
    const ptr = ex.blood_alloc(bytes.length, 16) >>> 0;
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  }

  function freeBuf(ptr, len) {
    if (ptr && len) ex.blood_free(ptr, len);
  }

  function readFrame(handle, expectedLen) {
    const len = expectedLen >>> 0;
    if (len === 0) return null;
    if (len > outCap) {
      ex.blood_free(outPtr, outCap);
      outCap = Math.max(len, outCap * 2);
      outPtr = ex.blood_alloc(outCap, 16) >>> 0;
    }
    const written = ex.vault_read_frame(handle, outPtr, outCap) >>> 0;
    return new Uint8Array(ex.memory.buffer, outPtr, written).slice();
  }

  let searchTimer = null;
  let loadMoreObserver = null;
  let observedLoadMoreNode = null;
  let currentTheme = readStorage(THEME_KEY, "auto");

  function watchLoadMore(rootEl) {
    const node = rootEl.querySelector("#rv-load-more");
    if (node === observedLoadMoreNode) return;
    if (loadMoreObserver) {
      loadMoreObserver.disconnect();
      loadMoreObserver = null;
    }
    observedLoadMoreNode = node;
    if (node && typeof IntersectionObserver !== "undefined") {
      loadMoreObserver = new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            if (e.isIntersecting) {
              sendHostMsg(HOST_LOAD_MORE_INTERSECT, "");
              break;
            }
          }
        },
        { rootMargin: "400px 0px" },
      );
      loadMoreObserver.observe(node);
    }
  }

  const domHost = createDomHost(
    root,
    (handlerId, payload) => dispatchUiEvent(handlerId, payload),
    (rootEl) => {
      hydrateMediaElements(rootEl);
      watchLoadMore(rootEl);
    },
  );

  // Hidden file input for Add modal multi-file upload
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.accept = "image/*,video/*";
  fileInput.style.display = "none";
  document.body.appendChild(fileInput);
  let pendingUploadOptions = {};

  const convex = createConvexAdapter(convexUrl, {
    onAuthState: (state) => sendHostMsg(HOST_AUTH_STATE, state),
    onAuthError: (msg) => sendHostMsg(HOST_AUTH_ERROR, msg),
    onReactions: (rows) => sendHostMsg(HOST_REACTIONS_LIST, JSON.stringify(rows || [])),
    onUser: (user) => sendHostMsg(HOST_USER_DATA, JSON.stringify(user)),
    onSettings: (settings) => sendHostMsg(HOST_SETTINGS_DATA, JSON.stringify(settings)),
    onUploadProgress: (prog) => sendHostMsg(HOST_UPLOAD_PROGRESS, JSON.stringify(prog)),
  });

  fileInput.addEventListener("change", async () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = "";
    if (files.length === 0) return;
    try {
      const res = await convex.uploadFiles(files, pendingUploadOptions);
      sendHostMsg(HOST_UPLOAD_DONE, JSON.stringify({ ...res, trigger: "modal" }));
    } catch (err) {
      sendHostMsg(
        HOST_UPLOAD_DONE,
        JSON.stringify({ trigger: "modal", error: err instanceof Error ? err.message : "Upload failed." }),
      );
    }
  });

  // Initialize Blood WASM app state
  const initPayload = JSON.stringify({
    convexUrl,
    pathname: window.location.pathname || "/",
    search: window.location.search || "",
    workMode: readStorage(WORK_MODE_KEY, "0") === "1",
    theme: currentTheme,
    mobile: isMobileDevice(),
    canShare: canUseWebShare(),
  });
  const initBuf = allocString(initPayload);
  const handle = ex.vault_init(initBuf.ptr, initBuf.len);
  freeBuf(initBuf.ptr, initBuf.len);

  // Render initial frame immediately (initial frame size read via a 0-op event or direct read)
  const initialBytes = (() => {
    const written = ex.vault_read_frame(handle, outPtr, outCap) >>> 0;
    return new Uint8Array(ex.memory.buffer, outPtr, written).slice();
  })();
  runCommands(domHost.applyFrame(initialBytes));

  function dispatchUiEvent(handlerId, payload) {
    const buf = allocString(payload || "");
    const frameLen = ex.vault_event(handle, handlerId >>> 0, buf.ptr, buf.len);
    freeBuf(buf.ptr, buf.len);
    const bytes = readFrame(handle, frameLen);
    if (bytes) runCommands(domHost.applyFrame(bytes));
  }

  function sendHostMsg(msgKind, payload) {
    const buf = allocString(payload || "");
    const frameLen = ex.vault_host_msg(handle, msgKind >>> 0, buf.ptr, buf.len);
    freeBuf(buf.ptr, buf.len);
    const bytes = readFrame(handle, frameLen);
    if (bytes) runCommands(domHost.applyFrame(bytes));
  }

  function runCommands(cmds) {
    for (const { kind, payload } of cmds) {
      switch (kind) {
        case CMD_REPLACE_URL:
          if (window.location.pathname + window.location.search !== payload) {
            window.history.replaceState(null, "", payload);
          }
          break;
        case CMD_SET_THEME:
          currentTheme = payload;
          applyTheme(payload);
          break;
        case CMD_SAVE_WORK_MODE:
          try {
            localStorage.setItem(WORK_MODE_KEY, payload);
          } catch {}
          break;
        case CMD_FOCUS_SELECTOR:
          document.querySelector(payload)?.focus();
          break;
        case CMD_BLUR_SELECTOR:
          document.querySelector(payload)?.blur();
          break;
        case CMD_COPY_TEXT: {
          const nl = payload.indexOf("\n");
          const tag = payload.slice(0, nl);
          const text = payload.slice(nl + 1);
          void navigator.clipboard?.writeText(text).then(() => {
            setTimeout(() => sendHostMsg(HOST_BADGE_CLEAR, tag), 1600);
          });
          break;
        }
        case CMD_COPY_FILENAME:
          void navigator.clipboard?.writeText(payload).then(() => {
            setTimeout(() => sendHostMsg(HOST_BADGE_CLEAR, "filename"), 1400);
          });
          break;
        case CMD_CONVEX_MUTATION: {
          const req = JSON.parse(payload);
          void convex
            .mutation(req.path, req.args)
            .then((res) => {
              if (req.tag === "save_notes") sendHostMsg(HOST_MUTATION_RESULT, "save_notes:ok");
              else if (req.tag === "reindex_one") sendHostMsg(HOST_MUTATION_RESULT, "reindex_one:ok");
              else if (req.tag === "delete") sendHostMsg(HOST_MUTATION_RESULT, "delete:ok");
              else if (req.tag === "gen_token") sendHostMsg(HOST_TOKEN_DONE, "gen:ok");
              else if (req.tag === "rotate_token") sendHostMsg(HOST_TOKEN_DONE, "rotate:ok");
              else if (req.tag === "reindex_all") sendHostMsg(HOST_REINDEX_DONE, JSON.stringify(res || {}));
            })
            .catch(() => {
              if (req.tag === "save_notes") sendHostMsg(HOST_MUTATION_RESULT, "save_notes:err");
              else if (req.tag === "reindex_one") sendHostMsg(HOST_MUTATION_RESULT, "reindex_one:err");
              else if (req.tag === "delete") sendHostMsg(HOST_MUTATION_RESULT, "delete:err");
              else if (req.tag === "gen_token" || req.tag === "rotate_token") sendHostMsg(HOST_TOKEN_DONE, "err");
              else if (req.tag === "reindex_all") sendHostMsg(HOST_REINDEX_DONE, "err");
            });
          break;
        }
        case CMD_CONVEX_ACTION: {
          const req = JSON.parse(payload);
          void convex
            .action(req.path, req.args)
            .then((res) => {
              if (req.tag === "semantic_search") {
                sendHostMsg(HOST_SEARCH_RESULT, JSON.stringify(res || { results: [], mode: "keyword" }));
              } else if (req.tag === "import_modal" || req.tag === "import_paste") {
                sendHostMsg(HOST_IMPORT_DONE, JSON.stringify(res || {}));
              }
            })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              if (req.tag === "semantic_search") {
                sendHostMsg(HOST_SEARCH_RESULT, JSON.stringify({ results: [], mode: "keyword" }));
              } else if (req.tag === "import_modal" || req.tag === "import_paste") {
                sendHostMsg(HOST_IMPORT_ERROR, msg);
              }
            });
          break;
        }
        case CMD_AUTH_SIGNIN_PASSWORD:
          void convex.signInPassword(JSON.parse(payload));
          break;
        case CMD_AUTH_SIGNIN_GOOGLE:
          void convex.signInGoogle();
          break;
        case CMD_AUTH_SIGNOUT:
          void convex.signOut();
          break;
        case CMD_MEDIA_PRIMARY: {
          const item = JSON.parse(payload);
          void performPrimaryAction(item)
            .then((action) => {
              void convex.mutation("reactions:markUsed", { id: item.id }).catch(() => {});
              const label = action === "copied" ? "Copied" : action === "shared" ? "Shared" : "Saved";
              const toastMsg =
                action === "copied"
                  ? "Copied PNG to clipboard. Paste directly into Teams."
                  : action === "downloaded"
                    ? item.mediaType === "gif"
                      ? "Downloaded GIF. Drag into Teams or chat."
                      : "Downloaded video clip."
                    : "";
              sendHostMsg(HOST_ACTION_FEEDBACK, JSON.stringify({ id: item.id, busy: false, label, toastMsg, toastTone: "success" }));
            })
            .catch((err) => {
              if (err instanceof DOMException && err.name === "AbortError") {
                sendHostMsg(HOST_ACTION_FEEDBACK, JSON.stringify({ id: item.id, busy: false }));
                return;
              }
              sendHostMsg(
                HOST_ACTION_FEEDBACK,
                JSON.stringify({
                  id: item.id,
                  busy: false,
                  toastMsg: err instanceof Error ? err.message : "Could not copy or download.",
                  toastTone: "error",
                }),
              );
            });
          break;
        }
        case CMD_MEDIA_COPY: {
          const item = JSON.parse(payload);
          void copyImageToClipboard(item)
            .then(() => {
              void convex.mutation("reactions:markUsed", { id: item.id }).catch(() => {});
              sendHostMsg(HOST_ACTION_FEEDBACK, JSON.stringify({ id: item.id, busy: false, toastMsg: "Copied PNG to clipboard.", toastTone: "success" }));
            })
            .catch((err) => {
              sendHostMsg(
                HOST_ACTION_FEEDBACK,
                JSON.stringify({ id: item.id, busy: false, toastMsg: err instanceof Error ? err.message : "Could not copy image.", toastTone: "error" }),
              );
            });
          break;
        }
        case CMD_MEDIA_SHARE: {
          const item = JSON.parse(payload);
          void shareReactionFile(item)
            .then((ok) => {
              if (ok) void convex.mutation("reactions:markUsed", { id: item.id }).catch(() => {});
              else sendHostMsg(HOST_ACTION_FEEDBACK, JSON.stringify({ id: item.id, busy: false, toastMsg: "Native file sharing is not supported on this browser.", toastTone: "info" }));
            })
            .catch((err) => {
              if (!(err instanceof DOMException && err.name === "AbortError")) {
                sendHostMsg(HOST_ACTION_FEEDBACK, JSON.stringify({ id: item.id, busy: false, toastMsg: "Share failed.", toastTone: "error" }));
              }
            });
          break;
        }
        case CMD_MEDIA_DOWNLOAD: {
          const item = JSON.parse(payload);
          void downloadReactionFile(item)
            .then(() => {
              void convex.mutation("reactions:markUsed", { id: item.id }).catch(() => {});
              sendHostMsg(HOST_ACTION_FEEDBACK, JSON.stringify({ id: item.id, busy: false, toastMsg: "Downloaded file.", toastTone: "success" }));
            })
            .catch(() => {
              sendHostMsg(HOST_ACTION_FEEDBACK, JSON.stringify({ id: item.id, busy: false, toastMsg: "Download failed.", toastTone: "error" }));
            });
          break;
        }
        case CMD_MEDIA_EVICT:
          void evictCachedMedia(payload);
          break;
        case CMD_MEDIA_CLEAR_CACHE:
          void clearMediaCache();
          break;
        case CMD_OPEN_FILE_PICKER:
          pendingUploadOptions = JSON.parse(payload || "{}");
          fileInput.click();
          break;
        case CMD_CONFIRM_DELETE:
          if (window.confirm("Delete this reaction permanently?")) {
            sendHostMsg(HOST_DELETE_CONFIRMED, payload);
          }
          break;
        case CMD_SCHEDULE_SEARCH:
          if (searchTimer) clearTimeout(searchTimer);
          searchTimer = setTimeout(() => sendHostMsg(HOST_SEARCH_TRIGGER, ""), 220);
          break;
        case CMD_CANCEL_SEARCH:
          if (searchTimer) {
            clearTimeout(searchTimer);
            searchTimer = null;
          }
          break;
        case CMD_SCHEDULE_TOAST_DISMISS:
          setTimeout(() => sendHostMsg(HOST_TOAST_DISMISS, payload), 3400);
          break;
        case CMD_SCHEDULE_BADGE_CLEAR:
          setTimeout(() => sendHostMsg(HOST_BADGE_CLEAR, payload), 1200);
          break;
        case CMD_VIDEO_PLAY:
          root.querySelector(`video[data-vid-id="${CSS.escape(payload)}"]`)?.play?.().catch(() => {});
          break;
        case CMD_VIDEO_PAUSE:
          root.querySelector(`video[data-vid-id="${CSS.escape(payload)}"]`)?.pause?.();
          break;
      }
    }
  }

  // Global keyboard shortcuts ("/" focuses search, "Escape" closes modals or clears search)
  window.addEventListener("keydown", (e) => {
    const target = e.target instanceof HTMLElement ? e.target : null;
    const inInput =
      target !== null &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
    if (e.key === "/" && !inInput) {
      e.preventDefault();
      sendHostMsg(HOST_SHORTCUT_SLASH, "");
    } else if (e.key === "Escape") {
      sendHostMsg(HOST_SHORTCUT_ESC, "");
    }
  });

  // Global Ctrl+V / Cmd+V paste (files or X/Twitter links)
  window.addEventListener("paste", async (e) => {
    const target = e.target instanceof HTMLElement ? e.target : null;
    const inInput =
      target !== null &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
    if (inInput || !e.clipboardData) return;

    const files = Array.from(e.clipboardData.files || []);
    if (files.length > 0) {
      e.preventDefault();
      try {
        const res = await convex.uploadFiles(files);
        sendHostMsg(HOST_UPLOAD_DONE, JSON.stringify({ ...res, trigger: "paste" }));
      } catch (err) {
        sendHostMsg(
          HOST_UPLOAD_DONE,
          JSON.stringify({ trigger: "paste", error: err instanceof Error ? err.message : "Upload failed." }),
        );
      }
      return;
    }

    const text = e.clipboardData.getData("text/plain")?.trim();
    if (text && /^https?:\/\/(www\.|mobile\.)?(x|twitter|fxtwitter|vxtwitter|fixupx)\.com\/[^/]+\/status\/\d+/i.test(text)) {
      e.preventDefault();
      sendHostMsg(HOST_PASTE_X_START, text);
    }
  });

  // Global Drag & Drop bulk upload
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    if (++dragDepth === 1) sendHostMsg(HOST_DRAG_STATE, "1");
  });
  window.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
  });
  window.addEventListener("dragleave", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    if (--dragDepth <= 0) {
      dragDepth = 0;
      sendHostMsg(HOST_DRAG_STATE, "0");
    }
  });
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    dragDepth = 0;
    sendHostMsg(HOST_DRAG_STATE, "0");
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;
    try {
      const res = await convex.uploadFiles(files);
      sendHostMsg(HOST_UPLOAD_DONE, JSON.stringify({ ...res, trigger: "drop" }));
    } catch (err) {
      sendHostMsg(
        HOST_UPLOAD_DONE,
        JSON.stringify({ trigger: "drop", error: err instanceof Error ? err.message : "Upload failed." }),
      );
    }
  });

  // Sync browser back/forward navigation and system color-scheme changes
  window.addEventListener("popstate", () => {
    sendHostMsg(
      HOST_POPSTATE,
      JSON.stringify({ pathname: window.location.pathname, search: window.location.search }),
    );
  });

  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (currentTheme === "auto") applyTheme("auto");
  });

  // Kick off Convex auth + realtime sync
  await convex.init();

  // Trigger initial semantic search if URL already has ?q=...
  const initialQ = new URLSearchParams(window.location.search).get("q")?.trim();
  if (initialQ) {
    sendHostMsg(HOST_SEARCH_TRIGGER, "");
  }
}

boot().catch((err) => {
  console.error("Reaction Vault Blood boot failed:", err);
  const root = document.getElementById("root");
  if (root) {
    root.innerHTML = `<div style="padding:32px;font-family:monospace;color:#ff4d63">Failed to boot Blood WASM runtime: ${String(err)}</div>`;
  }
});
