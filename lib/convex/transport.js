// Lightweight Convex WebSocket Sync + HTTP RPC + @convex-dev/auth compatible transport adapter
// Zero npm dependencies. Preserves exact localStorage auth session keys from @convex-dev/auth.

import { generateGifThumbnail, sha256Hex } from "../media/browser.js";

const CONVEX_PROTO_VERSION = "1.24.0";

function storageNamespace(url) {
  return url.replace(/[^a-zA-Z0-9]/g, "");
}

function makeUuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 3) | 8).toString(16);
  });
}

function decodeConvexValue(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(decodeConvexValue);
  if ("$integer" in v) {
    // Convex int64 little-endian base64
    const bin = atob(v.$integer);
    let n = 0;
    for (let i = bin.length - 1; i >= 0; i--) n = n * 256 + bin.charCodeAt(i);
    return n;
  }
  if ("$float" in v) {
    const bin = atob(v.$float);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new DataView(arr.buffer).getFloat64(0, true);
  }
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    out[k] = decodeConvexValue(val);
  }
  return out;
}

function detectMediaType(file) {
  const mime = (file.type || "").toLowerCase();
  const name = (file.name || "").toLowerCase();
  if (mime === "image/gif" || name.endsWith(".gif")) return "gif";
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|avif|bmp)$/.test(name)) return "image";
  if (mime.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/.test(name)) return "video";
  return null;
}

export function createConvexAdapter(convexUrl, callbacks) {
  const baseUrl = convexUrl.replace(/\/+$/, "");
  const ns = storageNamespace(baseUrl);
  const JWT_KEY = `__convexAuthJWT_${ns}`;
  const REFRESH_KEY = `__convexAuthRefreshToken_${ns}`;
  const VERIFIER_KEY = `__convexAuthOAuthVerifier_${ns}`;

  let jwt = null;
  let refreshToken = null;
  let refreshingPromise = null;
  let ws = null;
  let wsConnectionCount = 0;
  let wsReconnectTimer = null;
  let wsRetries = 0;
  let wsIdentityVersion = 0;
  let wsChunks = null;
  const sessionId = makeUuid();

  const subscriptions = [
    { queryId: 0, udfPath: "reactions:list", args: [{ limit: 500 }], onValue: callbacks.onReactions },
    { queryId: 1, udfPath: "settings:getCurrentUser", args: [{}], onValue: callbacks.onUser },
    { queryId: 2, udfPath: "settings:getSettings", args: [{}], onValue: callbacks.onSettings },
  ];

  function readStorage(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  }

  function writeStorage(k, v) {
    try {
      if (v === null || v === undefined) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch {
      // ignore
    }
  }

  async function rpc(kind, path, argsObj = {}, opts = {}) {
    const useAuth = opts.auth !== false;
    const exec = async (token) => {
      const headers = {
        "Content-Type": "application/json",
        "Convex-Client": `blood-${CONVEX_PROTO_VERSION}`,
      };
      if (useAuth && token) {
        headers["Authorization"] = `Bearer ${token}`;
      }
      const res = await fetch(`${baseUrl}/api/${kind}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          path,
          format: "convex_encoded_json",
          args: [argsObj],
        }),
      });
      if (!res.ok && res.status !== 560) {
        const txt = await res.text().catch(() => `HTTP ${res.status}`);
        const err = new Error(txt || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      if (data.status === "success") {
        return decodeConvexValue(data.value);
      }
      const err = new Error(data.errorMessage || "Convex call failed");
      err.isAuthError =
        data.errorCode === "AuthError" ||
        /Unauthenticated|Not authenticated|JWT|expired/i.test(err.message);
      throw err;
    };

    try {
      return await exec(jwt);
    } catch (err) {
      if (useAuth && !opts._retried && (err.status === 401 || err.isAuthError) && refreshToken) {
        const ok = await refreshAccessToken();
        if (ok) {
          return await rpc(kind, path, argsObj, { ...opts, _retried: true });
        }
      }
      throw err;
    }
  }

  function setTokens(tokens, persist = true) {
    if (!tokens || !tokens.token) {
      jwt = null;
      refreshToken = null;
      if (persist) {
        writeStorage(JWT_KEY, null);
        writeStorage(REFRESH_KEY, null);
      }
      stopWebSocket();
      callbacks.onAuthState("unauthenticated");
      return;
    }
    jwt = tokens.token;
    if (tokens.refreshToken !== undefined) {
      refreshToken = tokens.refreshToken;
    }
    if (persist) {
      writeStorage(JWT_KEY, jwt);
      if (refreshToken) writeStorage(REFRESH_KEY, refreshToken);
    }
    callbacks.onAuthState("authenticated");
    connectWebSocket();
  }

  async function refreshAccessToken() {
    if (!refreshToken) return false;
    if (refreshingPromise) return await refreshingPromise;
    refreshingPromise = (async () => {
      try {
        const res = await rpc("action", "auth:signIn", { refreshToken }, { auth: false });
        if (res && res.tokens && res.tokens.token) {
          setTokens(res.tokens, true);
          return true;
        }
        setTokens(null, true);
        return false;
      } catch {
        setTokens(null, true);
        return false;
      } finally {
        refreshingPromise = null;
      }
    })();
    return await refreshingPromise;
  }

  function stopWebSocket() {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    if (ws) {
      try {
        ws.onclose = null;
        ws.close();
      } catch {
        // ignore
      }
      ws = null;
    }
  }

  function sendWs(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  function handleTransition(msg) {
    if (!Array.isArray(msg.modifications)) return;
    for (const mod of msg.modifications) {
      if (mod.type === "QueryUpdated") {
        const sub = subscriptions.find((s) => s.queryId === mod.queryId);
        if (sub && sub.onValue) {
          sub.onValue(decodeConvexValue(mod.value ?? null));
        }
      }
    }
  }

  function connectWebSocket() {
    if (!jwt) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      const baseVersion = wsIdentityVersion++;
      sendWs({ type: "Authenticate", baseVersion, tokenType: "User", value: jwt });
      return;
    }
    stopWebSocket();
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/api/${CONVEX_PROTO_VERSION}/sync`;
    ws = new WebSocket(wsUrl);
    wsChunks = null;

    ws.onopen = () => {
      wsRetries = 0;
      wsIdentityVersion = 1;
      sendWs({
        type: "Connect",
        sessionId,
        connectionCount: wsConnectionCount++,
      });
      sendWs({
        type: "Authenticate",
        baseVersion: 0,
        tokenType: "User",
        value: jwt,
      });
      sendWs({
        type: "ModifyQuerySet",
        baseVersion: 0,
        newVersion: 1,
        modifications: subscriptions.map((s) => ({
          type: "Add",
          queryId: s.queryId,
          udfPath: s.udfPath,
          args: s.args,
        })),
      });
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === "Transition") {
        handleTransition(msg);
      } else if (msg.type === "TransitionChunk") {
        if (!wsChunks || wsChunks.id !== msg.transitionId) {
          wsChunks = { id: msg.transitionId, parts: [], total: msg.totalParts };
        }
        wsChunks.parts[msg.partNumber] = msg.chunk;
        if (wsChunks.parts.filter((p) => p !== undefined).length === wsChunks.total) {
          try {
            handleTransition(JSON.parse(wsChunks.parts.join("")));
          } catch {
            // ignore
          }
          wsChunks = null;
        }
      } else if (msg.type === "AuthError") {
        void refreshAccessToken();
      } else if (msg.type === "Ping") {
        // Server keepalive
      }
    };

    ws.onclose = () => {
      ws = null;
      if (!jwt) return;
      const delay = Math.min(1000 * Math.pow(2, wsRetries++), 15000);
      wsReconnectTimer = setTimeout(connectWebSocket, delay);
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  }

  // Sync auth across browser tabs
  window.addEventListener("storage", (e) => {
    if (e.key === JWT_KEY) {
      if (!e.newValue) setTokens(null, false);
      else {
        refreshToken = readStorage(REFRESH_KEY);
        setTokens({ token: e.newValue, refreshToken }, false);
      }
    }
  });

  async function init() {
    if (!baseUrl) {
      callbacks.onAuthState("unauthenticated");
      return;
    }
    const url = new URL(window.location.href);
    const code = url.searchParams.get("code");
    if (code) {
      url.searchParams.delete("code");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
      const verifier = readStorage(VERIFIER_KEY) || undefined;
      writeStorage(VERIFIER_KEY, null);
      try {
        const res = await rpc("action", "auth:signIn", { params: { code }, verifier }, { auth: false });
        if (res && res.tokens) {
          setTokens(res.tokens, true);
          return;
        }
      } catch (err) {
        callbacks.onAuthError(err instanceof Error ? err.message : String(err));
      }
    }

    const storedJwt = readStorage(JWT_KEY);
    const storedRefresh = readStorage(REFRESH_KEY);
    if (storedJwt) {
      refreshToken = storedRefresh;
      setTokens({ token: storedJwt, refreshToken: storedRefresh }, false);
    } else if (storedRefresh) {
      refreshToken = storedRefresh;
      await refreshAccessToken();
    } else {
      callbacks.onAuthState("unauthenticated");
    }
  }

  async function signInPassword({ email, password, flow }) {
    try {
      const res = await rpc(
        "action",
        "auth:signIn",
        { provider: "password", params: { email, password, flow } },
        { auth: false },
      );
      if (res && res.tokens) {
        setTokens(res.tokens, true);
      } else {
        callbacks.onAuthError("Sign in did not return a session.");
      }
    } catch (err) {
      callbacks.onAuthError(err instanceof Error ? err.message : String(err));
    }
  }

  async function signInGoogle() {
    try {
      const res = await rpc("action", "auth:signIn", { provider: "google", params: {} }, { auth: false });
      if (res && res.redirect) {
        if (res.verifier) writeStorage(VERIFIER_KEY, res.verifier);
        window.location.href = res.redirect;
        return;
      }
      if (res && res.tokens) {
        setTokens(res.tokens, true);
      }
    } catch (err) {
      callbacks.onAuthError(err instanceof Error ? err.message : String(err));
    }
  }

  async function signOut() {
    try {
      await rpc("action", "auth:signOut", {});
    } catch {
      // ignore already signed out
    }
    setTokens(null, true);
  }

  async function uploadFiles(files, options = {}) {
    const valid = [];
    for (const file of files) {
      if (!file || file.size === 0) continue;
      const mediaType = detectMediaType(file);
      if (mediaType) valid.push({ file, mediaType });
    }
    const skipped = files.length - valid.length;
    if (valid.length === 0) {
      return { uploaded: 0, duplicates: 0, skipped };
    }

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
        ? await rpc("query", "reactions:findByContentHashes", {
            hashes: candidates.map((c) => c.contentHash),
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

    const uploadBlob = async (blob, mimeType, suffix) => {
      const args = { mimeType };
      if (suffix) args.suffix = suffix;
      const target = await rpc("action", "r2:createUploadTarget", args);
      if (target.provider === "r2") {
        const res = await fetch(target.uploadUrl, {
          method: "PUT",
          headers: target.headers,
          body: blob,
        });
        if (!res.ok) throw new Error(`Upload failed (${res.status})`);
        return { r2Key: target.r2Key };
      }
      const res = await fetch(target.uploadUrl, {
        method: "POST",
        headers: { "Content-Type": mimeType },
        body: blob,
      });
      if (!res.ok) throw new Error(`Upload failed (${res.status})`);
      const json = await res.json();
      return { storageId: json.storageId };
    };

    let uploaded = 0;
    let cursor = 0;
    const worker = async () => {
      while (cursor < toUpload.length) {
        const item = toUpload[cursor++];
        try {
          const thumbPromise =
            item.mediaType === "gif" && item.mimeType === "image/gif"
              ? generateGifThumbnail(item.file).then((t) =>
                  t ? uploadBlob(t.blob, t.mimeType, "thumb").catch(() => null) : null,
                )
              : Promise.resolve(null);

          const [mainStored, thumbStored] = await Promise.all([
            uploadBlob(item.file, item.mimeType),
            thumbPromise,
          ]);

          const createArgs = {
            contentHash: item.contentHash,
            mediaType: item.mediaType,
            mimeType: item.mimeType,
            fileName: item.file.name,
            sfw: options.sfw !== undefined ? options.sfw : true,
          };
          if (mainStored.storageId) createArgs.storageId = mainStored.storageId;
          if (mainStored.r2Key) createArgs.r2Key = mainStored.r2Key;
          if (thumbStored && thumbStored.storageId) createArgs.thumbnailStorageId = thumbStored.storageId;
          if (thumbStored && thumbStored.r2Key) createArgs.r2ThumbnailKey = thumbStored.r2Key;
          if (options.notes) createArgs.userNotes = options.notes;

          const outcome = await rpc("mutation", "reactions:createFromUpload", createArgs);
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
    return { uploaded, duplicates, skipped };
  }

  return {
    init,
    query: (path, args) => rpc("query", path, args),
    mutation: (path, args) => rpc("mutation", path, args),
    action: (path, args) => rpc("action", path, args),
    signInPassword,
    signInGoogle,
    signOut,
    uploadFiles,
  };
}
