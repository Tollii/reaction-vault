/**
 * Reaction Vault — Cloudflare Worker Async I/O Host
 * Routing, cookie/token parsing, password/email validation, Google OAuth URLs, D1 row hydration,
 * hybrid search ranking, X/Twitter extraction, AI vision JSON parsing, filenames, R2 keys,
 * search text composition, and OTLP policy all run in compiled Blood WebAssembly (`worker/server.wasm`).
 * This file only bridges Cloudflare Workers I/O (D1 SQLite, R2 bucket, Web Crypto, outbound fetch).
 */

import serverWasm from "./server.wasm";

const enc = new TextEncoder();
const dec = new TextDecoder();

const OP_RANK_SEARCH = 1;
const OP_PARSE_X_URL = 2;
const OP_EXTRACT_FXTWITTER = 3;
const OP_EXTRACT_SYNDICATION = 4;
const OP_BUILD_FILENAME = 5;
const OP_R2_KEY = 6;
const OP_BUILD_SEARCH_TEXT = 7;
const OP_OTEL_VALIDATE = 8;
const OP_ROUTE_REQUEST = 9;
const OP_VALIDATE_PASSWORD_AUTH = 10;
const OP_BUILD_GOOGLE_AUTH_URL = 11;
const OP_HYDRATE_ROWS = 12;
const OP_PARSE_VISION = 13;
const OP_DETECT_MEDIA = 14;

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const SESSION_COOKIE = "rv_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMBEDDING_DIMS = 768;

let wasmExports = null;
let serverHandle = 0n;

function bloodCall(op, payload) {
  if (!wasmExports) {
    const inst = new WebAssembly.Instance(serverWasm, {});
    wasmExports = inst.exports;
    if (typeof wasmExports.__wasm_call_ctors === "function") wasmExports.__wasm_call_ctors();
    serverHandle = wasmExports.server_init();
  }
  const ex = wasmExports;
  const str = typeof payload === "string" ? payload : JSON.stringify(payload);
  const bytes = enc.encode(str);
  const inPtr = bytes.length > 0 ? ex.blood_alloc(bytes.length, 16) >>> 0 : 0;
  if (inPtr) new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
  const outLen = ex.server_call(serverHandle, op >>> 0, inPtr, bytes.length) >>> 0;
  if (inPtr) ex.blood_free(inPtr, bytes.length);
  if (outLen === 0) return {};
  const outPtr = ex.blood_alloc(outLen, 16) >>> 0;
  const written = ex.server_read_result(serverHandle, outPtr, outLen) >>> 0;
  const text = dec.decode(new Uint8Array(ex.memory.buffer, outPtr, written));
  ex.blood_free(outPtr, outLen);
  return JSON.parse(text);
}

// --- Web Crypto & Binary Helpers (I/O primitives unavailable in wasm32) ---

const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const randomHex = (n) => bytesToHex(crypto.getRandomValues(new Uint8Array(n)));
const sha256Hex = async (d) => bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", typeof d === "string" ? enc.encode(d) : d)));
const base64Url = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  return `pbkdf2$100000$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyPassword(password, stored) {
  if (!stored?.startsWith("pbkdf2$")) return false;
  const [, iterStr, saltHex, expectedHex] = stored.split("$");
  if (!saltHex || !expectedHex) return false;
  const salt = new Uint8Array(saltHex.length / 2);
  for (let i = 0; i < salt.length; i++) salt[i] = parseInt(saltHex.slice(i * 2, i * 2 + 2), 16);
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: Number(iterStr), hash: "SHA-256" }, key, 256);
  const actual = bytesToHex(new Uint8Array(bits));
  if (actual.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  return diff === 0;
}

const sessionCookieHeader = (token, isHttps, clear = false) =>
  [
    `${SESSION_COOKIE}=${clear ? "" : encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    clear ? "Max-Age=0" : `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    ...(isHttps ? ["Secure"] : []),
  ].join("; ");

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const ingestJson = (body, status = 200) =>
  json(body, status, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Ingest-Token, X-File-Name, X-Notes, traceparent, tracestate, x-request-id",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  });

const hydrateRows = (rows, env, origin) =>
  bloodCall(OP_HYDRATE_ROWS, { rows: rows || [], r2PublicUrl: (env.R2_PUBLIC_URL || "").trim(), origin }).rows || [];

const floatArrayToBlob = (nums) => new Uint8Array(new Float32Array(nums).buffer);

function blobToFloatArray(blob) {
  if (!blob) return [];
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  if (bytes.byteLength < 4) return [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Array(Math.floor(bytes.byteLength / 4));
  for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// --- Session & AI I/O ---

async function getSessionUser(token, env) {
  if (!token) return null;
  const hash = await sha256Hex(token);
  return (
    (await env.DB.prepare(
      "SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
    ).bind(hash, Date.now()).first()) || null
  );
}

async function createSession(env, userId) {
  const token = randomHex(32);
  const now = Date.now();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, now + SESSION_TTL_MS, now)
    .run();
  return token;
}

const isAiConfigured = (env) => Boolean((env.GOOGLE_GENERATIVE_AI_API_KEY || "").trim() || (env.AI_GATEWAY_API_KEY || "").trim());

async function embedText(env, text) {
  const geminiKey = (env.GOOGLE_GENERATIVE_AI_API_KEY || "").trim();
  const gatewayKey = (env.AI_GATEWAY_API_KEY || "").trim();
  if (geminiKey) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "models/gemini-embedding-001", content: { parts: [{ text }] }, outputDimensionality: EMBEDDING_DIMS }),
      },
    );
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.embedding?.values)) return data.embedding.values;
    }
  }
  if (gatewayKey) {
    const res = await fetch("https://ai-gateway.vercel.sh/v1/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${gatewayKey}` },
      body: JSON.stringify({ model: "google/gemini-embedding-001", input: text, dimensions: EMBEDDING_DIMS }),
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.data?.[0]?.embedding)) return data.data[0].embedding;
    }
  }
  throw new Error("Embedding request failed");
}

async function fetchVisionRawJson(env, bytes, mimeType, sourceText) {
  const prompt =
    "Analyze this reaction image or meme for a personal reaction search library. " +
    "Focus on why someone would reply with it in chat (Teams, X, iMessage) and include meme template names, facial expressions, text in the image, and colloquial vibes." +
    (sourceText ? `\nOriginal post caption for extra context: "${sourceText}"` : "") +
    '\nReturn strictly JSON with keys: {"shortSlug":"2-4 lowercase hyphenated words","caption":"1-2 sentences","ocrText":"visible text or empty string","vibes":"8-14 comma-separated emotions/slang/situations","sfw":true}';
  const b64 = bytesToBase64(bytes);
  const geminiKey = (env.GOOGLE_GENERATIVE_AI_API_KEY || "").trim();
  const gatewayKey = (env.AI_GATEWAY_API_KEY || "").trim();

  if (geminiKey) {
    const model = (env.AI_VISION_MODEL || "gemini-2.5-flash-lite").replace(/^google\//, "");
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: b64 } }] }],
          generationConfig: { responseMimeType: "application/json" },
        }),
      },
    );
    if (res.ok) {
      const raw = (await res.json())?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      if (raw) return raw;
    }
  }
  if (gatewayKey) {
    const res = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${gatewayKey}` },
      body: JSON.stringify({
        model: env.AI_VISION_MODEL || "google/gemini-2.5-flash-lite",
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: `data:${mimeType};base64,${b64}` } }] }],
      }),
    });
    if (res.ok) {
      const raw = (await res.json())?.choices?.[0]?.message?.content || "";
      if (raw) return raw;
    }
  }
  throw new Error("Vision analysis request failed");
}

async function indexReaction(env, reactionId, embeddingOnly = false) {
  const row = await env.DB.prepare("SELECT * FROM reactions WHERE id = ?").bind(reactionId).first();
  if (!row) return;

  if (!isAiConfigured(env)) {
    const status = row.media_type === "video" ? "ready" : "skipped";
    await env.DB.prepare("UPDATE reactions SET status = ?, error_message = ? WHERE id = ?")
      .bind(status, status === "skipped" ? "Add GOOGLE_GENERATIVE_AI_API_KEY or AI_GATEWAY_API_KEY secret to enable AI tagging." : null, reactionId)
      .run();
    return;
  }

  try {
    let aiCaption = row.ai_caption || "";
    let aiOcrText = row.ai_ocr_text || "";
    let aiVibes = row.ai_vibes || "";
    let sfw = Boolean(row.sfw);
    let fileName = row.file_name || "";
    let searchText = "";

    if (!embeddingOnly && row.media_type !== "video") {
      const isVideoBacked = (row.mime_type || "").startsWith("video/");
      const key = isVideoBacked ? row.r2_thumbnail_key : row.r2_key;
      const obj = key ? await env.MEDIA.get(key) : null;
      if (obj) {
        const bytes = new Uint8Array(await obj.arrayBuffer());
        const mime = isVideoBacked ? (obj.httpMetadata?.contentType || "image/jpeg") : (row.mime_type || "image/png");
        const rawJson = await fetchVisionRawJson(env, bytes, mime, row.source_text || "");
        const parsed = bloodCall(OP_PARSE_VISION, {
          rawJson,
          mimeType: row.mime_type,
          mediaType: row.media_type,
          fallbackFileName: fileName,
          userNotes: row.user_notes || "",
          sourceText: row.source_text || "",
          sourceAuthor: row.source_author || "",
          defaultSfw: sfw,
          suffixSeed: Date.now(),
        });
        if (!parsed.ok) throw new Error("Could not parse vision model response");
        ({ aiCaption, aiOcrText, aiVibes, sfw, fileName, searchText } = parsed);
      }
    }

    if (!searchText) {
      searchText =
        bloodCall(OP_BUILD_SEARCH_TEXT, {
          aiCaption,
          aiVibes,
          aiOcrText,
          userNotes: row.user_notes || "",
          sourceText: row.source_text || "",
          sourceAuthor: row.source_author || "",
          fileName,
          fallbackMediaType: row.media_type,
        }).searchText || row.media_type;
    }

    if (searchText.trim()) {
      const vec = await embedText(env, searchText);
      await env.DB.prepare("INSERT OR REPLACE INTO reaction_embeddings (reaction_id, user_id, embedding) VALUES (?, ?, ?)")
        .bind(reactionId, row.user_id, floatArrayToBlob(vec))
        .run();
    }

    await env.DB.prepare(
      "UPDATE reactions SET file_name = ?, ai_caption = ?, ai_ocr_text = ?, ai_vibes = ?, sfw = ?, search_text = ?, status = 'ready', error_message = NULL WHERE id = ?",
    ).bind(fileName || null, aiCaption || null, aiOcrText || null, aiVibes || null, sfw ? 1 : 0, searchText, reactionId).run();
  } catch (err) {
    await env.DB.prepare("UPDATE reactions SET status = 'failed', error_message = ? WHERE id = ?")
      .bind((err instanceof Error ? err.message : String(err)).slice(0, 240), reactionId)
      .run();
  }
}

// --- Media Storage & X Importer I/O ---

async function saveMediaToVault(env, ctx, params) {
  const { userId, bytes, mimeType, mediaType, thumbBytes, thumbMime, fileName, userNotes, sfw, sourceUrl, sourceAuthor, sourceText, width, height } = params;
  const contentHash = params.contentHash || (await sha256Hex(bytes));
  const existing = await env.DB.prepare("SELECT id FROM reactions WHERE user_id = ? AND content_hash = ? LIMIT 1").bind(userId, contentHash).first();
  if (existing) return { kind: "duplicate", id: existing.id };

  const prefix = (env.R2_KEY_PREFIX || "prod").trim();
  const r2Key = bloodCall(OP_R2_KEY, { prefix, userId, mimeType, uuid: crypto.randomUUID() }).key;
  await env.MEDIA.put(r2Key, bytes, { httpMetadata: { contentType: mimeType, cacheControl: IMMUTABLE_CACHE } });

  let r2ThumbnailKey = null;
  if (thumbBytes?.byteLength) {
    const tMime = thumbMime || "image/jpeg";
    r2ThumbnailKey = bloodCall(OP_R2_KEY, { prefix, userId, mimeType: tMime, suffix: "thumb", uuid: crypto.randomUUID() }).key;
    await env.MEDIA.put(r2ThumbnailKey, thumbBytes, { httpMetadata: { contentType: tMime, cacheControl: IMMUTABLE_CACHE } });
  }

  const finalName =
    bloodCall(OP_BUILD_FILENAME, {
      baseText: userNotes || sourceText || "",
      mimeType,
      mediaType,
      fallbackFileName: fileName || "",
      suffixSeed: Date.now() ^ Math.floor(Math.random() * 1e9),
    }).fileName || fileName || "reaction";

  const searchText =
    bloodCall(OP_BUILD_SEARCH_TEXT, {
      userNotes: userNotes || "",
      sourceText: sourceText || "",
      sourceAuthor: sourceAuthor || "",
      fileName: finalName,
      fallbackMediaType: mediaType,
    }).searchText || mediaType;

  const needsAi = mediaType !== "video" || Boolean((userNotes || sourceText || "").trim());
  const id = `rx_${randomHex(12)}`;
  await env.DB.prepare(
    `INSERT INTO reactions (
      id, user_id, r2_key, r2_thumbnail_key, content_hash, media_type, mime_type,
      file_name, width, height, source_url, source_author, source_text,
      user_notes, search_text, sfw, favorite, use_count, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
  ).bind(
    id, userId, r2Key, r2ThumbnailKey, contentHash, mediaType, mimeType, finalName,
    width ?? null, height ?? null, sourceUrl || null, sourceAuthor || null, sourceText || null,
    (userNotes || "").trim() || null, searchText, sfw === false ? 0 : 1, needsAi ? "indexing" : "ready", Date.now(),
  ).run();

  if (needsAi) ctx.waitUntil(indexReaction(env, id, false));
  return { kind: "created", id };
}

async function downloadRemoteBytes(url, fallbackMime) {
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`Failed to download media (${res.status})`);
  if (Number(res.headers.get("content-length") || "0") > MAX_DOWNLOAD_BYTES) throw new Error("Media file exceeds 25 MB limit");
  const ab = await res.arrayBuffer();
  if (ab.byteLength === 0) throw new Error("Downloaded media file was empty");
  if (ab.byteLength > MAX_DOWNLOAD_BYTES) throw new Error("Media file exceeds 25 MB limit");
  return { bytes: new Uint8Array(ab), mimeType: (res.headers.get("content-type") || "").split(";")[0].trim() || fallbackMime };
}

async function resolveTweetMedia(rawUrl) {
  const parsedRef = bloodCall(OP_PARSE_X_URL, rawUrl);
  if (!parsedRef.valid) return { isX: false, extracted: null, error: "" };

  let extracted = null;
  let lastReason = "";
  let networkFailed = false;
  try {
    const fx = await fetch(`https://api.fxtwitter.com/${parsedRef.user}/status/${parsedRef.postId}`, {
      headers: { "User-Agent": "ReactionVault/2.0", Accept: "application/json" },
    });
    if (fx.status === 404 || fx.status === 401 || fx.status === 403) {
      lastReason = "private_or_deleted";
    } else if (fx.ok) {
      const out = bloodCall(OP_EXTRACT_FXTWITTER, { rawUrl, payloadJson: await fx.text() });
      if (out.ok && out.media?.length) extracted = out;
      else if (out.reason) lastReason = out.reason;
    } else {
      networkFailed = true;
    }
  } catch {
    networkFailed = true;
  }

  if (!extracted) {
    try {
      const syn = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${parsedRef.postId}&token=x`, {
        headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
      });
      if (syn.ok) {
        const out = bloodCall(OP_EXTRACT_SYNDICATION, { rawUrl, payloadJson: await syn.text() });
        if (out.ok && out.media?.length) extracted = out;
        else if (out.reason && !lastReason) lastReason = out.reason;
      } else if (syn.status === 404) {
        if (!lastReason) lastReason = "private_or_deleted";
      } else {
        networkFailed = true;
      }
    } catch {
      networkFailed = true;
    }
  }

  if (extracted) return { isX: true, extracted, error: "" };
  if (lastReason === "no_media") {
    return { isX: true, extracted: null, error: "That X post doesn't contain any photo, GIF, or video." };
  }
  if (lastReason === "private_or_deleted" || lastReason === "not_found") {
    return { isX: true, extracted: null, error: "That X post is private, protected, or deleted." };
  }
  return {
    isX: true,
    extracted: null,
    error: networkFailed
      ? "Could not reach X right now. Try again in a moment."
      : "Could not find importable media on that X post.",
  };
}

async function runUrlImport(env, ctx, { userId, rawUrl, userNotes, sfw, selectedIndices }) {
  const resolved = await resolveTweetMedia(rawUrl);
  if (resolved.isX) {
    if (!resolved.extracted) throw new Error(resolved.error);
    const extracted = resolved.extracted;
    const picked = Array.isArray(selectedIndices) && selectedIndices.length > 0
      ? extracted.media.filter((_, idx) => selectedIndices.includes(idx))
      : extracted.media;
    if (picked.length === 0) throw new Error("Select at least one frame to import.");

    let importedCount = 0, duplicateCount = 0;
    const importedIds = [];
    const duplicateIds = [];
    for (const m of picked) {
      const dl = await downloadRemoteBytes(m.url, m.mimeType || "image/jpeg");
      let thumbBytes = null, thumbMime = null;
      if (m.thumbnailUrl) {
        try { ({ bytes: thumbBytes, mimeType: thumbMime } = await downloadRemoteBytes(m.thumbnailUrl, "image/jpeg")); } catch {}
      }
      const out = await saveMediaToVault(env, ctx, {
        userId, bytes: dl.bytes, mimeType: dl.mimeType, mediaType: m.mediaType || "image",
        thumbBytes, thumbMime, width: m.width || null, height: m.height || null,
        sourceUrl: extracted.canonicalUrl, sourceAuthor: extracted.author, sourceText: extracted.text, userNotes, sfw,
      });
      if (out.kind === "duplicate") { duplicateCount++; duplicateIds.push(out.id); }
      else { importedCount++; importedIds.push(out.id); }
    }
    return { importedCount, duplicateCount, importedIds, duplicateIds, author: extracted.author || null };
  }

  const dl = await downloadRemoteBytes(rawUrl, "image/jpeg");
  const mediaType = bloodCall(OP_DETECT_MEDIA, { mimeType: dl.mimeType, fileName: rawUrl }).mediaType;
  if (!mediaType) throw new Error(`Unsupported URL content type: ${dl.mimeType}`);
  const out = await saveMediaToVault(env, ctx, { userId, bytes: dl.bytes, mimeType: dl.mimeType, mediaType, sourceUrl: rawUrl, userNotes, sfw });
  return {
    importedCount: out.kind === "created" ? 1 : 0,
    duplicateCount: out.kind === "duplicate" ? 1 : 0,
    importedIds: out.kind === "created" ? [out.id] : [],
    duplicateIds: out.kind === "duplicate" ? [out.id] : [],
    author: null,
  };
}

async function handleIngest(request, env, ctx, ingestToken) {
  if (request.method === "OPTIONS") return ingestJson({ ok: true }, 204);
  if (request.method !== "POST") return ingestJson({ error: "Method not allowed" }, 405);
  if (!ingestToken) return ingestJson({ error: "Missing ingest token" }, 401);

  const settingsRow = await env.DB.prepare("SELECT user_id FROM user_settings WHERE ingest_token = ?").bind(ingestToken).first();
  if (!settingsRow) return ingestJson({ error: "Invalid ingest token" }, 401);
  const userId = settingsRow.user_id;
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  const headerNotes = request.headers.get("x-notes") || "";
  const headerFileName = request.headers.get("x-file-name") || "";

  try {
    if (ct.includes("application/json")) {
      const body = await request.json();
      const rawUrl = (body.url || body.text || "").trim();
      if (!rawUrl) return ingestJson({ error: "Missing url" }, 400);
      const res = await runUrlImport(env, ctx, { userId, rawUrl, userNotes: body.notes || headerNotes, sfw: body.sfw !== false });
      const msg = res.importedCount > 0 ? `Saved ${res.importedCount} reaction${res.importedCount === 1 ? "" : "s"}!` : res.duplicateCount > 0 ? "Already in your vault!" : "No new reactions saved.";
      return ingestJson({ ok: true, ...res, message: msg });
    }
    if (ct.includes("multipart/form-data")) {
      const form = await request.formData();
      const file = form.get("file");
      const urlVal = String(form.get("url") || "").trim();
      const notes = String(form.get("notes") || headerNotes || "").trim();
      if (urlVal) {
        const res = await runUrlImport(env, ctx, { userId, rawUrl: urlVal, userNotes: notes, sfw: true });
        return ingestJson({ ok: true, ...res, message: res.importedCount > 0 ? `Saved ${res.importedCount}!` : "Already in your vault!" });
      }
      if (file && typeof file.arrayBuffer === "function") {
        const mediaType = bloodCall(OP_DETECT_MEDIA, { mimeType: file.type || "", fileName: file.name || headerFileName }).mediaType;
        if (!mediaType) return ingestJson({ error: "Unsupported media file" }, 400);
        const out = await saveMediaToVault(env, ctx, {
          userId, bytes: new Uint8Array(await file.arrayBuffer()),
          mimeType: file.type || (mediaType === "gif" ? "image/gif" : mediaType === "video" ? "video/mp4" : "image/png"),
          mediaType, fileName: file.name || headerFileName, userNotes: notes, sfw: true,
        });
        return ingestJson({ ok: true, importedCount: out.kind === "created" ? 1 : 0, duplicateCount: out.kind === "duplicate" ? 1 : 0, message: out.kind === "duplicate" ? "Already in your vault!" : "Saved 1 reaction!" });
      }
      return ingestJson({ error: "No file or url provided" }, 400);
    }
    if (ct.startsWith("text/")) {
      const extractedUrl = bloodCall(OP_DETECT_MEDIA, { textPayload: await request.text() }).extractedUrl;
      if (!extractedUrl) return ingestJson({ error: "No URL found in text payload" }, 400);
      const res = await runUrlImport(env, ctx, { userId, rawUrl: extractedUrl, userNotes: headerNotes, sfw: true });
      return ingestJson({ ok: true, ...res, message: res.importedCount > 0 ? `Saved ${res.importedCount}!` : "Already in your vault!" });
    }
    const ab = await request.arrayBuffer();
    if (ab.byteLength === 0) return ingestJson({ error: "Empty request body" }, 400);
    if (ab.byteLength < 2048) {
      const extractedUrl = bloodCall(OP_DETECT_MEDIA, { textPayload: dec.decode(new Uint8Array(ab)).trim() }).extractedUrl;
      if (extractedUrl) {
        const res = await runUrlImport(env, ctx, { userId, rawUrl: extractedUrl, userNotes: headerNotes, sfw: true });
        return ingestJson({ ok: true, ...res, message: res.importedCount > 0 ? `Saved ${res.importedCount}!` : "Already in your vault!" });
      }
    }
    const mime = ct.split(";")[0].trim() || "image/jpeg";
    const mediaType = bloodCall(OP_DETECT_MEDIA, { mimeType: mime, fileName: headerFileName }).mediaType || "image";
    const out = await saveMediaToVault(env, ctx, { userId, bytes: new Uint8Array(ab), mimeType: mime, mediaType, fileName: headerFileName, userNotes: headerNotes, sfw: true });
    return ingestJson({ ok: true, importedCount: out.kind === "created" ? 1 : 0, duplicateCount: out.kind === "duplicate" ? 1 : 0, message: out.kind === "duplicate" ? "Already in your vault!" : "Saved 1 reaction!" });
  } catch (err) {
    return ingestJson({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isHttps = url.protocol === "https:";
    const decision = bloodCall(OP_ROUTE_REQUEST, {
      method: request.method,
      pathname: url.pathname,
      cookieHeader: request.headers.get("cookie") || "",
      authHeader: request.headers.get("authorization") || "",
      xIngestToken: request.headers.get("x-ingest-token") || "",
    });

    if (decision.route === "assets") return env.ASSETS.fetch(request);
    if (decision.route === "ingest") return handleIngest(request, env, ctx, decision.ingestToken);

    if (decision.route === "otel") {
      const body = await request.arrayBuffer();
      const clientIp = (request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim() || "unknown";
      const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host") || url.host;
      const otel = bloodCall(OP_OTEL_VALIDATE, {
        disabled: env.OTEL_SDK_DISABLED === "true", host,
        origin: request.headers.get("origin") || "", referer: request.headers.get("referer") || "",
        clientIp, contentType: request.headers.get("content-type") || "", bodyBytes: body.byteLength, nowMs: Date.now(),
        directEndpoint: env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || "", baseEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT || "", rawHeaders: env.OTEL_EXPORTER_OTLP_HEADERS || "",
      });
      if (!otel.forward) return otel.status === 204 ? new Response(null, { status: 204 }) : json({ error: otel.error }, otel.status || 400);
      const headers = new Headers({ "Content-Type": otel.forwardContentType || "application/json" });
      for (const h of otel.headers || []) headers.set(h.key, h.value);
      try { return new Response(null, { status: (await fetch(otel.endpoint, { method: "POST", headers, body })).ok ? 202 : 502 }); }
      catch { return new Response(null, { status: 502 }); }
    }

    if (decision.route === "media") {
      const obj = await env.MEDIA.get(decision.param);
      if (!obj) return new Response("Not found", { status: 404 });
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      headers.set("Cache-Control", IMMUTABLE_CACHE);
      return new Response(obj.body, { headers });
    }

    if (decision.route === "auth_me") {
      const user = await getSessionUser(decision.sessionToken, env);
      return json({
        user: user ? { _id: user.id, email: user.email, name: user.name } : null,
        ownerLocked: Boolean((env.ALLOWED_EMAIL || "").trim()),
      });
    }

    if (decision.route === "auth_password") {
      const body = await request.json().catch(() => ({}));
      const chk = bloodCall(OP_VALIDATE_PASSWORD_AUTH, {
        email: String(body.email || ""), password: String(body.password || ""), flow: String(body.flow || "signIn"), allowedEmail: env.ALLOWED_EMAIL || "",
      });
      if (!chk.ok) return json({ error: chk.error }, chk.status);
      const existing = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(chk.email).first();
      let userId;
      if (chk.flow === "signUp") {
        if (existing) return json({ error: "AccountAlreadyExists" }, 409);
        userId = `usr_${randomHex(12)}`;
        await env.DB.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, NULL, ?, ?)")
          .bind(userId, chk.email, await hashPassword(String(body.password || "")), Date.now()).run();
      } else {
        if (!existing) return json({ error: "InvalidAccountId" }, 401);
        if (!existing.password_hash) return json({ error: "This account uses Google sign-in. Click Continue with Google above." }, 401);
        if (!(await verifyPassword(String(body.password || ""), existing.password_hash))) return json({ error: "InvalidSecret" }, 401);
        userId = existing.id;
      }
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookieHeader(await createSession(env, userId), isHttps) });
    }

    if (decision.route === "auth_google") {
      const state = randomHex(16);
      const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
      const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
      const g = bloodCall(OP_BUILD_GOOGLE_AUTH_URL, {
        clientId: env.AUTH_GOOGLE_ID || "", clientSecret: env.AUTH_GOOGLE_SECRET || "", origin: url.origin, state, challenge,
      });
      if (g.ok) await env.DB.prepare("INSERT INTO oauth_states (state, verifier, created_at) VALUES (?, ?, ?)").bind(state, verifier, Date.now()).run();
      return Response.redirect(g.redirectUrl, 302);
    }

    if (decision.route === "auth_google_callback") {
      const code = url.searchParams.get("code") || "";
      const state = url.searchParams.get("state") || "";
      if (!code || !state) return Response.redirect(`${url.origin}/?auth_error=${encodeURIComponent("Google sign-in was cancelled.")}`, 302);
      const stRow = await env.DB.prepare("SELECT verifier FROM oauth_states WHERE state = ?").bind(state).first();
      await env.DB.prepare("DELETE FROM oauth_states WHERE state = ? OR created_at < ?").bind(state, Date.now() - 600000).run();
      if (!stRow) return Response.redirect(`${url.origin}/?auth_error=${encodeURIComponent("Sign-in session expired. Please try again.")}`, 302);
      try {
        const tokRes = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: (env.AUTH_GOOGLE_ID || "").trim(), client_secret: (env.AUTH_GOOGLE_SECRET || "").trim(),
            code, code_verifier: stRow.verifier, grant_type: "authorization_code", redirect_uri: `${url.origin}/api/auth/google/callback`,
          }),
        });
        if (!tokRes.ok) throw new Error("Google token exchange failed");
        const tokData = await tokRes.json();
        const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${tokData.access_token}` } });
        if (!infoRes.ok) throw new Error("Could not fetch Google profile");
        const profile = await infoRes.json();
        const chk = bloodCall(OP_VALIDATE_PASSWORD_AUTH, { email: String(profile.email || ""), password: "oauth-placeholder", flow: "signIn", allowedEmail: env.ALLOWED_EMAIL || "" });
        if (!chk.ok) throw new Error(chk.error);
        const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(chk.email).first();
        let userId;
        if (existing) {
          userId = existing.id;
          await env.DB.prepare("UPDATE users SET google_sub = COALESCE(google_sub, ?), name = COALESCE(name, ?) WHERE id = ?").bind(profile.sub || null, profile.name || null, userId).run();
        } else {
          userId = `usr_${randomHex(12)}`;
          await env.DB.prepare("INSERT INTO users (id, email, name, google_sub, created_at) VALUES (?, ?, ?, ?, ?)").bind(userId, chk.email, profile.name || null, profile.sub || null, Date.now()).run();
        }
        return new Response(null, { status: 302, headers: { Location: `${url.origin}/`, "Set-Cookie": sessionCookieHeader(await createSession(env, userId), isHttps) } });
      } catch (err) {
        return Response.redirect(`${url.origin}/?auth_error=${encodeURIComponent(err instanceof Error ? err.message : "Google sign-in failed")}`, 302);
      }
    }

    if (decision.route === "auth_signout") {
      if (decision.sessionToken) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(decision.sessionToken)).run();
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookieHeader("", isHttps, true) });
    }

    // Authenticated API routes
    const user = await getSessionUser(decision.sessionToken, env);
    if (!user) return json({ error: "Not authenticated" }, 401);

    if (decision.route === "reactions_list") {
      const paged = url.searchParams.get("paged") === "1";
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || (paged ? 200 : 500)), 1), 500);
      const before = Number(url.searchParams.get("before") || "0");
      const queryLimit = paged ? limit + 1 : limit;
      const res = before > 0
        ? await env.DB.prepare("SELECT * FROM reactions WHERE user_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?").bind(user.id, before, queryLimit).all()
        : await env.DB.prepare("SELECT * FROM reactions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?").bind(user.id, queryLimit).all();
      const rawRows = res.results || [];
      if (!paged) return json(hydrateRows(rawRows, env, url.origin));
      const hasMore = rawRows.length > limit;
      const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
      const nextBefore = hasMore && pageRows.length > 0 ? Number(pageRows[pageRows.length - 1].created_at) : null;
      return json({ items: hydrateRows(pageRows, env, url.origin), hasMore, nextBefore });
    }

    if (decision.route === "reactions_check_hashes") {
      const body = await request.json();
      const hashes = Array.from(new Set(Array.isArray(body.hashes) ? body.hashes : [])).slice(0, 100).filter(Boolean);
      if (!hashes.length) return json([]);
      const res = await env.DB.prepare(`SELECT id, content_hash FROM reactions WHERE user_id = ? AND content_hash IN (${hashes.map(() => "?").join(",")})`).bind(user.id, ...hashes).all();
      return json((res.results || []).map((r) => ({ contentHash: r.content_hash, reactionId: r.id })));
    }

    if (decision.route === "reactions_upload") {
      const form = await request.formData();
      const file = form.get("file");
      if (!file || typeof file.arrayBuffer !== "function") return json({ error: "Missing file" }, 400);
      const thumb = form.get("thumbnail");
      const mediaType = String(form.get("mediaType") || bloodCall(OP_DETECT_MEDIA, { mimeType: file.type || "", fileName: file.name || "" }).mediaType || "image");
      return json(await saveMediaToVault(env, ctx, {
        userId: user.id, bytes: new Uint8Array(await file.arrayBuffer()), mimeType: String(form.get("mimeType") || file.type || "image/png"), mediaType,
        thumbBytes: thumb && typeof thumb.arrayBuffer === "function" ? new Uint8Array(await thumb.arrayBuffer()) : null,
        thumbMime: thumb?.type || "image/webp", contentHash: String(form.get("contentHash") || "") || undefined,
        fileName: String(form.get("fileName") || file.name || ""), userNotes: String(form.get("userNotes") || ""), sfw: String(form.get("sfw") || "true") !== "false",
      }));
    }

    if (decision.route === "reactions_reindex_missing") {
      const targets = (await env.DB.prepare("SELECT id FROM reactions WHERE user_id = ? AND media_type != 'video' AND status IN ('failed', 'skipped')").bind(user.id).all()).results || [];
      for (const t of targets) {
        await env.DB.prepare("UPDATE reactions SET status = 'indexing', error_message = NULL WHERE id = ?").bind(t.id).run();
        ctx.waitUntil(indexReaction(env, t.id, false));
      }
      return json({ scheduled: targets.length });
    }

    if (["reaction_used", "reaction_reindex", "reaction_patch", "reaction_delete"].includes(decision.route)) {
      const id = decision.param;
      const doc = await env.DB.prepare("SELECT * FROM reactions WHERE id = ? AND user_id = ?").bind(id, user.id).first();
      if (!doc) return json({ error: "Reaction not found" }, 404);

      if (decision.route === "reaction_used") {
        await env.DB.prepare("UPDATE reactions SET use_count = use_count + 1, last_used_at = ? WHERE id = ?").bind(Date.now(), id).run();
        return json({ ok: true });
      }
      if (decision.route === "reaction_reindex") {
        await env.DB.prepare("UPDATE reactions SET status = 'indexing', error_message = NULL WHERE id = ?").bind(id).run();
        ctx.waitUntil(indexReaction(env, id, false));
        return json({ ok: true });
      }
      if (decision.route === "reaction_patch") {
        const body = await request.json();
        const nextNotes = body.userNotes !== undefined ? String(body.userNotes).trim() : (doc.user_notes || "");
        const notesChanged = body.userNotes !== undefined && nextNotes !== (doc.user_notes || "");
        const searchText = notesChanged
          ? bloodCall(OP_BUILD_SEARCH_TEXT, {
              aiCaption: doc.ai_caption || "", aiVibes: doc.ai_vibes || "", aiOcrText: doc.ai_ocr_text || "",
              userNotes: nextNotes, sourceText: doc.source_text || "", sourceAuthor: doc.source_author || "",
              fileName: doc.file_name || "", fallbackMediaType: doc.media_type,
            }).searchText || doc.media_type
          : doc.search_text;
        await env.DB.prepare("UPDATE reactions SET user_notes = ?, sfw = ?, favorite = ?, search_text = ? WHERE id = ?")
          .bind(nextNotes || null, body.sfw !== undefined ? (body.sfw ? 1 : 0) : doc.sfw, body.favorite !== undefined ? (body.favorite ? 1 : 0) : doc.favorite, searchText, id).run();
        if (notesChanged) ctx.waitUntil(indexReaction(env, id, Boolean(doc.ai_caption || doc.media_type === "video")));
        return json({ ok: true });
      }
      const keys = [doc.r2_key, doc.r2_thumbnail_key].filter(Boolean);
      if (keys.length) await env.MEDIA.delete(keys);
      await env.DB.prepare("DELETE FROM reaction_embeddings WHERE reaction_id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM reactions WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }

    if (decision.route === "search") {
      const body = await request.json();
      const query = String(body.query || "").trim();
      if (!query) return json({ results: [], mode: "empty" });
      let queryEmbedding = [];
      if (isAiConfigured(env)) { try { queryEmbedding = await embedText(env, query); } catch {} }
      const rows = (await env.DB.prepare("SELECT r.*, e.embedding FROM reactions r LEFT JOIN reaction_embeddings e ON e.reaction_id = r.id WHERE r.user_id = ?").bind(user.id).all()).results || [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      const ranked = bloodCall(OP_RANK_SEARCH, {
        query, queryEmbedding, limit: Math.min(Number(body.limit || 64), 80),
        candidates: rows.map((r) => ({ id: r.id, searchText: r.search_text || "", embedding: queryEmbedding.length && r.embedding ? blobToFloatArray(r.embedding) : [] })),
      });
      const ordered = (ranked.ids || []).map((id) => byId.get(id)).filter(Boolean);
      return json({ results: hydrateRows(ordered, env, url.origin), mode: ranked.mode || "keyword" });
    }

    if (decision.route === "import_x_preview") {
      try {
        const body = await request.json();
        const rawUrl = String(body.url || "").trim();
        const resolved = await resolveTweetMedia(rawUrl);
        if (!resolved.isX) {
          return json({ ok: true, isX: false, author: null, text: "", canonicalUrl: rawUrl, selectedIndex: null, media: [] });
        }
        if (!resolved.extracted) return json({ error: resolved.error }, 400);
        const ex = resolved.extracted;
        return json({
          ok: true,
          isX: true,
          author: ex.author || null,
          text: ex.text || "",
          canonicalUrl: ex.canonicalUrl || rawUrl,
          selectedIndex: ex.selectedIndex ?? null,
          media: (ex.media || []).map((m, idx) => ({
            index: idx,
            url: m.url,
            thumbnailUrl: m.thumbnailUrl || m.url,
            mediaType: m.mediaType || "image",
            fromQuote: Boolean(m.fromQuote),
          })),
        });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : "Could not preview post." }, 400);
      }
    }

    if (decision.route === "import_x") {
      try {
        const body = await request.json();
        const selectedIndices = Array.isArray(body.selectedIndices) ? body.selectedIndices.map(Number).filter((n) => Number.isInteger(n) && n >= 0) : null;
        return json(await runUrlImport(env, ctx, {
          userId: user.id,
          rawUrl: String(body.url || "").trim(),
          userNotes: body.userNotes || "",
          sfw: body.sfw !== false,
          selectedIndices,
        }));
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : "Import failed" }, 400);
      }
    }

    if (decision.route === "settings_get") {
      const sRow = await env.DB.prepare("SELECT * FROM user_settings WHERE user_id = ?").bind(user.id).first();
      const counts = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN media_type != 'video' AND status IN ('failed', 'skipped') THEN 1 ELSE 0 END) AS unindexed FROM reactions WHERE user_id = ?").bind(user.id).first();
      return json({
        ingestToken: sRow?.ingest_token || null, rotatedAt: sRow?.rotated_at || null, aiConfigured: isAiConfigured(env),
        siteUrl: url.origin, totalReactions: Number(counts?.total || 0), unindexedCount: Number(counts?.unindexed || 0),
      });
    }

    if (decision.route === "settings_token") {
      const body = await request.json().catch(() => ({}));
      const existing = await env.DB.prepare("SELECT * FROM user_settings WHERE user_id = ?").bind(user.id).first();
      if (existing && !body.rotate) return json({ ingestToken: existing.ingest_token });
      const token = `rv_${randomHex(24)}`;
      const now = Date.now();
      if (existing) await env.DB.prepare("UPDATE user_settings SET ingest_token = ?, rotated_at = ? WHERE user_id = ?").bind(token, now, user.id).run();
      else await env.DB.prepare("INSERT INTO user_settings (user_id, ingest_token, created_at, rotated_at) VALUES (?, ?, ?, ?)").bind(user.id, token, now, now).run();
      return json({ ingestToken: token });
    }

    return json({ error: "Not found" }, 404);
  },
};
