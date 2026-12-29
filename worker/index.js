/**
 * Reaction Vault — Cloudflare Worker Edge Runtime
 * Core search ranking, X/Twitter extraction, filename generation, R2 key ownership,
 * and OTLP proxy validation run in compiled Blood WebAssembly (`worker/server.wasm`).
 * Storage uses Cloudflare D1 (SQLite) + native Cloudflare R2 binding (`env.MEDIA`).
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

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const SESSION_COOKIE = "rv_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMBEDDING_DIMS = 768;

let wasmExports = null;
let serverHandle = 0n;

function getBloodServer() {
  if (!wasmExports) {
    const instance = new WebAssembly.Instance(serverWasm, {});
    wasmExports = instance.exports;
    if (typeof wasmExports.__wasm_call_ctors === "function") {
      wasmExports.__wasm_call_ctors();
    }
    serverHandle = wasmExports.server_init();
  }
  return { ex: wasmExports, handle: serverHandle };
}

function bloodCall(op, payloadObjOrStr) {
  const { ex, handle } = getBloodServer();
  const str = typeof payloadObjOrStr === "string" ? payloadObjOrStr : JSON.stringify(payloadObjOrStr);
  const bytes = enc.encode(str);
  const inPtr = bytes.length > 0 ? ex.blood_alloc(bytes.length, 16) >>> 0 : 0;
  if (inPtr) new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
  const outLen = ex.server_call(handle, op >>> 0, inPtr, bytes.length) >>> 0;
  if (inPtr) ex.blood_free(inPtr, bytes.length);
  if (outLen === 0) return {};
  const outPtr = ex.blood_alloc(outLen, 16) >>> 0;
  const written = ex.server_read_result(handle, outPtr, outLen) >>> 0;
  const jsonText = dec.decode(new Uint8Array(ex.memory.buffer, outPtr, written));
  ex.blood_free(outPtr, outLen);
  return JSON.parse(jsonText);
}

// --- Crypto & Helpers ---

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function randomHex(byteLen) {
  const b = new Uint8Array(byteLen);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

async function sha256Hex(data) {
  const buf = typeof data === "string" ? enc.encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return bytesToHex(new Uint8Array(digest));
}

function base64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  return `pbkdf2$100000$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith("pbkdf2$")) return false;
  const parts = stored.split("$");
  if (parts.length !== 4) return false;
  const iters = Number(parts[1]);
  const saltHex = parts[2];
  const expectedHex = parts[3];
  const salt = new Uint8Array(saltHex.length / 2);
  for (let i = 0; i < salt.length; i++) salt[i] = parseInt(saltHex.slice(i * 2, i * 2 + 2), 16);
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: iters, hash: "SHA-256" }, key, 256);
  const actualHex = bytesToHex(new Uint8Array(bits));
  if (actualHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  return diff === 0;
}

function parseCookies(request) {
  const out = {};
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function sessionCookieHeader(token, isHttps, clear = false) {
  const parts = [
    `${SESSION_COOKIE}=${clear ? "" : encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    clear ? "Max-Age=0" : `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function ingestJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers":
        "Authorization, Content-Type, X-Ingest-Token, X-File-Name, X-Notes, traceparent, tracestate, x-request-id",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    },
  });
}

function buildPublicUrl(env, key, origin) {
  if (!key) return null;
  const base = (env.R2_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  const encodedPath = key
    .split("/")
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join("/");
  if (base) return `${base}/${encodedPath}`;
  return `${origin}/media/${encodedPath}`;
}

function hydrateRow(row, env, origin) {
  return {
    _id: row.id,
    _creationTime: row.created_at,
    r2Key: row.r2_key || null,
    r2ThumbnailKey: row.r2_thumbnail_key || null,
    mediaType: row.media_type,
    mimeType: row.mime_type,
    fileName: row.file_name || null,
    width: row.width ?? null,
    height: row.height ?? null,
    sourceUrl: row.source_url || null,
    sourceAuthor: row.source_author || null,
    sourceText: row.source_text || null,
    aiCaption: row.ai_caption || null,
    aiVibes: row.ai_vibes || null,
    aiOcrText: row.ai_ocr_text || null,
    userNotes: row.user_notes || null,
    searchText: row.search_text || "",
    sfw: Boolean(row.sfw),
    favorite: Boolean(row.favorite),
    useCount: Number(row.use_count || 0),
    lastUsedAt: row.last_used_at ?? null,
    status: row.status || "ready",
    errorMessage: row.error_message || null,
    url: buildPublicUrl(env, row.r2_key, origin),
    thumbnailUrl: buildPublicUrl(env, row.r2_thumbnail_key, origin),
  };
}

function floatArrayToBlob(nums) {
  const f32 = new Float32Array(nums.length);
  for (let i = 0; i < nums.length; i++) f32[i] = nums[i];
  return new Uint8Array(f32.buffer);
}

function blobToFloatArray(blob) {
  if (!blob) return [];
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  if (bytes.byteLength < 4) return [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = Math.floor(bytes.byteLength / 4);
  const out = new Array(count);
  for (let i = 0; i < count; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function detectMediaType(mimeType, fileName = "") {
  const m = (mimeType || "").toLowerCase();
  const n = (fileName || "").toLowerCase();
  if (m === "image/gif" || n.endsWith(".gif")) return "gif";
  if (m.startsWith("image/") || /\.(png|jpe?g|webp|avif|bmp)$/.test(n)) return "image";
  if (m.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/.test(n)) return "video";
  return null;
}

// --- Session & Auth ---

async function getSessionUser(request, env) {
  const cookies = parseCookies(request);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(tokenHash, now)
    .first();
  return row || null;
}

async function createSession(env, userId) {
  const rawToken = randomHex(32);
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(tokenHash, userId, now + SESSION_TTL_MS, now)
    .run();
  return rawToken;
}

function assertAllowedEmail(env, email) {
  const allowed = (env.ALLOWED_EMAIL || "").trim().toLowerCase();
  if (allowed && email !== allowed) {
    throw new Error("This Reaction Vault is restricted to its owner.");
  }
}

// --- AI Vision & Embedding (Direct REST: Gemini or Vercel AI Gateway) ---

function isAiConfigured(env) {
  return Boolean((env.GOOGLE_GENERATIVE_AI_API_KEY || "").trim() || (env.AI_GATEWAY_API_KEY || "").trim());
}

async function embedText(env, text) {
  const geminiKey = (env.GOOGLE_GENERATIVE_AI_API_KEY || "").trim();
  const gatewayKey = (env.AI_GATEWAY_API_KEY || "").trim();

  if (geminiKey) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "models/gemini-embedding-001",
          content: { parts: [{ text }] },
          outputDimensionality: EMBEDDING_DIMS,
        }),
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
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${gatewayKey}`,
      },
      body: JSON.stringify({
        model: "google/gemini-embedding-001",
        input: text,
        dimensions: EMBEDDING_DIMS,
      }),
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.data?.[0]?.embedding)) return data.data[0].embedding;
    }
  }

  throw new Error("Embedding request failed");
}

async function analyzeImageVision(env, bytes, mimeType, sourceText) {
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
          contents: [
            {
              role: "user",
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: b64 } },
              ],
            },
          ],
          generationConfig: { responseMimeType: "application/json" },
        }),
      },
    );
    if (res.ok) {
      const data = await res.json();
      const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      if (raw) return JSON.parse(raw);
    }
  }

  if (gatewayKey) {
    const model = env.AI_VISION_MODEL || "google/gemini-2.5-flash-lite";
    const res = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${gatewayKey}`,
      },
      body: JSON.stringify({
        model,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: `data:${mimeType};base64,${b64}` } },
            ],
          },
        ],
      }),
    });
    if (res.ok) {
      const data = await res.json();
      const raw = data?.choices?.[0]?.message?.content || "";
      if (raw) return JSON.parse(raw);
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

    if (!embeddingOnly && row.media_type !== "video") {
      const isVideoBacked = (row.mime_type || "").startsWith("video/");
      const key = isVideoBacked ? row.r2_thumbnail_key : row.r2_key;
      if (key) {
        const obj = await env.MEDIA.get(key);
        if (obj) {
          const bytes = new Uint8Array(await obj.arrayBuffer());
          const mime = isVideoBacked ? (obj.httpMetadata?.contentType || "image/jpeg") : (row.mime_type || "image/png");
          const out = await analyzeImageVision(env, bytes, mime, row.source_text || "");
          aiCaption = (out.caption || "").trim();
          aiOcrText = (out.ocrText || "").trim();
          aiVibes = (out.vibes || "").trim();
          if (typeof out.sfw === "boolean") sfw = out.sfw;
          const named = bloodCall(OP_BUILD_FILENAME, {
            baseText: out.shortSlug || aiCaption,
            mimeType: row.mime_type,
            mediaType: row.media_type,
            fallbackFileName: fileName,
            suffixSeed: Date.now(),
          });
          if (named.fileName) fileName = named.fileName;
        }
      }
    }

    const searchRes = bloodCall(OP_BUILD_SEARCH_TEXT, {
      aiCaption,
      aiVibes,
      aiOcrText,
      userNotes: row.user_notes || "",
      sourceText: row.source_text || "",
      sourceAuthor: row.source_author || "",
      fileName,
      fallbackMediaType: row.media_type,
    });
    const searchText = searchRes.searchText || row.media_type;

    if (searchText.trim().length > 0) {
      const vec = await embedText(env, searchText);
      const blob = floatArrayToBlob(vec);
      await env.DB.prepare(
        "INSERT OR REPLACE INTO reaction_embeddings (reaction_id, user_id, embedding) VALUES (?, ?, ?)",
      )
        .bind(reactionId, row.user_id, blob)
        .run();
    }

    await env.DB.prepare(
      `UPDATE reactions
       SET file_name = ?, ai_caption = ?, ai_ocr_text = ?, ai_vibes = ?, sfw = ?, search_text = ?, status = 'ready', error_message = NULL
       WHERE id = ?`,
    )
      .bind(fileName || null, aiCaption || null, aiOcrText || null, aiVibes || null, sfw ? 1 : 0, searchText, reactionId)
      .run();
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 240);
    await env.DB.prepare("UPDATE reactions SET status = 'failed', error_message = ? WHERE id = ?")
      .bind(msg, reactionId)
      .run();
  }
}

// --- Shared Media Save + X Importer ---

async function saveMediaToVault(env, ctx, params) {
  const { userId, bytes, mimeType, mediaType, thumbBytes, thumbMime, fileName, userNotes, sfw, sourceUrl, sourceAuthor, sourceText, width, height } = params;
  const contentHash = params.contentHash || (await sha256Hex(bytes));

  const existing = await env.DB.prepare(
    "SELECT id FROM reactions WHERE user_id = ? AND content_hash = ? LIMIT 1",
  )
    .bind(userId, contentHash)
    .first();
  if (existing) {
    return { kind: "duplicate", id: existing.id };
  }

  const prefix = (env.R2_KEY_PREFIX || "prod").trim();
  const r2Gen = bloodCall(OP_R2_KEY, {
    prefix,
    userId,
    mimeType,
    uuid: crypto.randomUUID(),
  });
  const r2Key = r2Gen.key;
  await env.MEDIA.put(r2Key, bytes, {
    httpMetadata: { contentType: mimeType, cacheControl: IMMUTABLE_CACHE },
  });

  let r2ThumbnailKey = null;
  if (thumbBytes && thumbBytes.byteLength > 0) {
    const tMime = thumbMime || "image/jpeg";
    const tGen = bloodCall(OP_R2_KEY, {
      prefix,
      userId,
      mimeType: tMime,
      suffix: "thumb",
      uuid: crypto.randomUUID(),
    });
    r2ThumbnailKey = tGen.key;
    await env.MEDIA.put(r2ThumbnailKey, thumbBytes, {
      httpMetadata: { contentType: tMime, cacheControl: IMMUTABLE_CACHE },
    });
  }

  const named = bloodCall(OP_BUILD_FILENAME, {
    baseText: userNotes || sourceText || "",
    mimeType,
    mediaType,
    fallbackFileName: fileName || "",
    suffixSeed: Date.now() ^ Math.floor(Math.random() * 1e9),
  });
  const finalName = named.fileName || fileName || "reaction";

  const stRes = bloodCall(OP_BUILD_SEARCH_TEXT, {
    userNotes: userNotes || "",
    sourceText: sourceText || "",
    sourceAuthor: sourceAuthor || "",
    fileName: finalName,
    fallbackMediaType: mediaType,
  });

  const needsAi = mediaType !== "video" || Boolean((userNotes || sourceText || "").trim());
  const id = `rx_${randomHex(12)}`;
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO reactions (
      id, user_id, r2_key, r2_thumbnail_key, content_hash, media_type, mime_type,
      file_name, width, height, source_url, source_author, source_text,
      user_notes, search_text, sfw, favorite, use_count, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
  )
    .bind(
      id,
      userId,
      r2Key,
      r2ThumbnailKey,
      contentHash,
      mediaType,
      mimeType,
      finalName,
      width ?? null,
      height ?? null,
      sourceUrl || null,
      sourceAuthor || null,
      sourceText || null,
      (userNotes || "").trim() || null,
      stRes.searchText || mediaType,
      sfw === false ? 0 : 1,
      needsAi ? "indexing" : "ready",
      now,
    )
    .run();

  if (needsAi) {
    ctx.waitUntil(indexReaction(env, id, false));
  }

  return { kind: "created", id };
}

async function downloadRemoteBytes(url, fallbackMime) {
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`Failed to download media (${res.status})`);
  const cl = Number(res.headers.get("content-length") || "0");
  if (cl > MAX_DOWNLOAD_BYTES) throw new Error("Media file exceeds 25 MB limit");
  const ab = await res.arrayBuffer();
  if (ab.byteLength === 0) throw new Error("Downloaded media file was empty");
  if (ab.byteLength > MAX_DOWNLOAD_BYTES) throw new Error("Media file exceeds 25 MB limit");
  const mimeType = (res.headers.get("content-type") || "").split(";")[0].trim() || fallbackMime;
  return { bytes: new Uint8Array(ab), mimeType };
}

async function runUrlImport(env, ctx, { userId, rawUrl, userNotes, sfw }) {
  const parsedRef = bloodCall(OP_PARSE_X_URL, rawUrl);
  if (parsedRef.valid) {
    let extracted = null;
    try {
      const fxRes = await fetch(`https://api.fxtwitter.com/${parsedRef.user}/status/${parsedRef.postId}`, {
        headers: { "User-Agent": "ReactionVault/2.0", Accept: "application/json" },
      });
      if (fxRes.ok) {
        const out = bloodCall(OP_EXTRACT_FXTWITTER, { rawUrl, payloadJson: await fxRes.text() });
        if (out.ok && Array.isArray(out.media) && out.media.length > 0) extracted = out;
      }
    } catch {}

    if (!extracted) {
      const synRes = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${parsedRef.postId}&token=x`, {
        headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
      });
      if (synRes.ok) {
        const out = bloodCall(OP_EXTRACT_SYNDICATION, { rawUrl, payloadJson: await synRes.text() });
        if (out.ok && Array.isArray(out.media) && out.media.length > 0) extracted = out;
      }
    }

    if (!extracted) {
      throw new Error("Could not fetch media from that X post. It may be private, deleted, or contain no media.");
    }

    let importedCount = 0;
    let duplicateCount = 0;
    for (let i = 0; i < extracted.media.length; i++) {
      const m = extracted.media[i];
      const dl = await downloadRemoteBytes(m.url, m.mimeType || "image/jpeg");
      let thumbBytes = null;
      let thumbMime = null;
      if (m.thumbnailUrl) {
        try {
          const tdl = await downloadRemoteBytes(m.thumbnailUrl, "image/jpeg");
          thumbBytes = tdl.bytes;
          thumbMime = tdl.mimeType;
        } catch {}
      }
      const outcome = await saveMediaToVault(env, ctx, {
        userId,
        bytes: dl.bytes,
        mimeType: dl.mimeType,
        mediaType: m.mediaType || "image",
        thumbBytes,
        thumbMime,
        width: m.width || null,
        height: m.height || null,
        sourceUrl: extracted.canonicalUrl,
        sourceAuthor: extracted.author,
        sourceText: extracted.text,
        userNotes,
        sfw,
      });
      if (outcome.kind === "duplicate") duplicateCount++;
      else importedCount++;
    }
    return { importedCount, duplicateCount, author: extracted.author || null };
  }

  // Fallback: direct media URL
  const dl = await downloadRemoteBytes(rawUrl, "image/jpeg");
  const mediaType = detectMediaType(dl.mimeType, rawUrl);
  if (!mediaType) throw new Error(`Unsupported URL content type: ${dl.mimeType}`);
  const outcome = await saveMediaToVault(env, ctx, {
    userId,
    bytes: dl.bytes,
    mimeType: dl.mimeType,
    mediaType,
    sourceUrl: rawUrl,
    userNotes,
    sfw,
  });
  return {
    importedCount: outcome.kind === "created" ? 1 : 0,
    duplicateCount: outcome.kind === "duplicate" ? 1 : 0,
    author: null,
  };
}

// --- Route Handlers ---

async function handleOtelProxy(request, env) {
  const body = await request.arrayBuffer();
  const fwdFor = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "unknown";
  const clientIp = fwdFor.split(",")[0].trim() || "unknown";
  const host =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    request.headers.get("host") ||
    new URL(request.url).host;

  const decision = bloodCall(OP_OTEL_VALIDATE, {
    disabled: env.OTEL_SDK_DISABLED === "true",
    host,
    origin: request.headers.get("origin") || "",
    referer: request.headers.get("referer") || "",
    clientIp,
    contentType: request.headers.get("content-type") || "",
    bodyBytes: body.byteLength,
    nowMs: Date.now(),
    directEndpoint: env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || "",
    baseEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT || "",
    rawHeaders: env.OTEL_EXPORTER_OTLP_HEADERS || "",
  });

  if (!decision.forward) {
    if (decision.status === 204) return new Response(null, { status: 204 });
    return json({ error: decision.error }, decision.status || 400);
  }

  const headers = new Headers({ "Content-Type": decision.forwardContentType || "application/json" });
  for (const h of decision.headers || []) headers.set(h.key, h.value);
  try {
    const up = await fetch(decision.endpoint, { method: "POST", headers, body });
    return new Response(null, { status: up.ok ? 202 : 502 });
  } catch {
    return new Response(null, { status: 502 });
  }
}

async function handleIngest(request, env, ctx) {
  if (request.method === "OPTIONS") return ingestJson({ ok: true }, 204);
  if (request.method !== "POST") return ingestJson({ error: "Method not allowed" }, 405);

  const authHeader = request.headers.get("authorization") || "";
  const xToken = request.headers.get("x-ingest-token") || "";
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : xToken.trim();
  if (!token) return ingestJson({ error: "Missing ingest token" }, 401);

  const settingsRow = await env.DB.prepare("SELECT user_id FROM user_settings WHERE ingest_token = ?")
    .bind(token)
    .first();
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
      const res = await runUrlImport(env, ctx, {
        userId,
        rawUrl,
        userNotes: body.notes || headerNotes,
        sfw: body.sfw !== false,
      });
      const msg =
        res.importedCount > 0
          ? `Saved ${res.importedCount} reaction${res.importedCount === 1 ? "" : "s"}!`
          : res.duplicateCount > 0
            ? "Already in your vault!"
            : "No new reactions saved.";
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
        const bytes = new Uint8Array(await file.arrayBuffer());
        const mediaType = detectMediaType(file.type, file.name || headerFileName);
        if (!mediaType) return ingestJson({ error: "Unsupported media file" }, 400);
        const out = await saveMediaToVault(env, ctx, {
          userId,
          bytes,
          mimeType: file.type || (mediaType === "gif" ? "image/gif" : mediaType === "video" ? "video/mp4" : "image/png"),
          mediaType,
          fileName: file.name || headerFileName,
          userNotes: notes,
          sfw: true,
        });
        return ingestJson({
          ok: true,
          importedCount: out.kind === "created" ? 1 : 0,
          duplicateCount: out.kind === "duplicate" ? 1 : 0,
          message: out.kind === "duplicate" ? "Already in your vault!" : "Saved 1 reaction!",
        });
      }
      return ingestJson({ error: "No file or url provided" }, 400);
    }

    if (ct.startsWith("text/")) {
      const txt = (await request.text()).trim();
      const match = txt.match(/https?:\/\/\S+/i);
      if (!match) return ingestJson({ error: "No URL found in text payload" }, 400);
      const res = await runUrlImport(env, ctx, { userId, rawUrl: match[0], userNotes: headerNotes, sfw: true });
      return ingestJson({ ok: true, ...res, message: res.importedCount > 0 ? `Saved ${res.importedCount}!` : "Already in your vault!" });
    }

    // Raw binary file (e.g., iPhone Shortcut Body = File)
    const ab = await request.arrayBuffer();
    if (ab.byteLength === 0) return ingestJson({ error: "Empty request body" }, 400);
    // Check if iOS Shortcut sent a URL as octet-stream text
    if (ab.byteLength < 2048) {
      const maybeText = dec.decode(new Uint8Array(ab)).trim();
      const match = maybeText.match(/^https?:\/\/\S+$/i);
      if (match) {
        const res = await runUrlImport(env, ctx, { userId, rawUrl: match[0], userNotes: headerNotes, sfw: true });
        return ingestJson({ ok: true, ...res, message: res.importedCount > 0 ? `Saved ${res.importedCount}!` : "Already in your vault!" });
      }
    }
    const mime = ct.split(";")[0].trim() || "image/jpeg";
    const mediaType = detectMediaType(mime, headerFileName) || "image";
    const out = await saveMediaToVault(env, ctx, {
      userId,
      bytes: new Uint8Array(ab),
      mimeType: mime,
      mediaType,
      fileName: headerFileName,
      userNotes: headerNotes,
      sfw: true,
    });
    return ingestJson({
      ok: true,
      importedCount: out.kind === "created" ? 1 : 0,
      duplicateCount: out.kind === "duplicate" ? 1 : 0,
      message: out.kind === "duplicate" ? "Already in your vault!" : "Saved 1 reaction!",
    });
  } catch (err) {
    return ingestJson({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const isHttps = url.protocol === "https:";

    // 1. iPhone Share Sheet Shortcut endpoint
    if (pathname === "/ingest") {
      return await handleIngest(request, env, ctx);
    }

    // 2. OTLP proxy (Blood WASM policy)
    if (pathname === "/api/otel" && request.method === "POST") {
      return await handleOtelProxy(request, env);
    }

    // 3. Direct R2 media fallback route
    if (pathname.startsWith("/media/") && request.method === "GET") {
      const key = decodeURIComponent(pathname.slice(7));
      const obj = await env.MEDIA.get(key);
      if (!obj) return new Response("Not found", { status: 404 });
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      headers.set("Cache-Control", IMMUTABLE_CACHE);
      return new Response(obj.body, { headers });
    }

    // 4. Auth routes
    if (pathname === "/api/me" && request.method === "GET") {
      const user = await getSessionUser(request, env);
      return json({ user: user ? { _id: user.id, email: user.email, name: user.name } : null });
    }

    if (pathname === "/api/auth/password" && request.method === "POST") {
      try {
        const body = await request.json();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const flow = body.flow === "signUp" ? "signUp" : "signIn";
        if (!email || !email.includes("@")) return json({ error: "Enter a valid email address." }, 400);
        if (password.length < 8) return json({ error: "Password must be at least 8 characters." }, 400);
        assertAllowedEmail(env, email);

        const existing = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
        let userId;
        if (flow === "signUp") {
          if (existing) {
            if (!existing.password_hash) {
              // Allow setting a password on a Google-only migrated account? Safer to require Google sign-in:
              return json({ error: "AccountAlreadyExists" }, 409);
            }
            return json({ error: "AccountAlreadyExists" }, 409);
          }
          userId = `usr_${randomHex(12)}`;
          const pwHash = await hashPassword(password);
          await env.DB.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, NULL, ?, ?)")
            .bind(userId, email, pwHash, Date.now())
            .run();
        } else {
          if (!existing) return json({ error: "InvalidAccountId" }, 401);
          if (!existing.password_hash) {
            return json({ error: "This account uses Google sign-in. Click Continue with Google above." }, 401);
          }
          const valid = await verifyPassword(password, existing.password_hash);
          if (!valid) return json({ error: "InvalidSecret" }, 401);
          userId = existing.id;
        }

        const token = await createSession(env, userId);
        return json({ ok: true }, 200, { "Set-Cookie": sessionCookieHeader(token, isHttps) });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : "Authentication failed" }, 403);
      }
    }

    if (pathname === "/api/auth/google" && request.method === "GET") {
      const clientId = (env.AUTH_GOOGLE_ID || "").trim();
      const clientSecret = (env.AUTH_GOOGLE_SECRET || "").trim();
      if (!clientId || !clientSecret) {
        return Response.redirect(`${url.origin}/?auth_error=${encodeURIComponent("Google sign-in is not configured yet (AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET).")}`, 302);
      }
      const state = randomHex(16);
      const verifierBytes = new Uint8Array(32);
      crypto.getRandomValues(verifierBytes);
      const verifier = base64Url(verifierBytes);
      const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
      await env.DB.prepare("INSERT INTO oauth_states (state, verifier, created_at) VALUES (?, ?, ?)")
        .bind(state, verifier, Date.now())
        .run();

      const redirectUri = `${url.origin}/api/auth/google/callback`;
      const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authUrl.searchParams.set("client_id", clientId);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", "openid email profile");
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      return Response.redirect(authUrl.toString(), 302);
    }

    if (pathname === "/api/auth/google/callback" && request.method === "GET") {
      const code = url.searchParams.get("code") || "";
      const state = url.searchParams.get("state") || "";
      if (!code || !state) {
        return Response.redirect(`${url.origin}/?auth_error=${encodeURIComponent("Google sign-in was cancelled.")}`, 302);
      }
      const stRow = await env.DB.prepare("SELECT verifier, created_at FROM oauth_states WHERE state = ?").bind(state).first();
      await env.DB.prepare("DELETE FROM oauth_states WHERE state = ? OR created_at < ?").bind(state, Date.now() - 10 * 60 * 1000).run();
      if (!stRow) {
        return Response.redirect(`${url.origin}/?auth_error=${encodeURIComponent("Sign-in session expired. Please try again.")}`, 302);
      }

      try {
        const redirectUri = `${url.origin}/api/auth/google/callback`;
        const tokRes = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: (env.AUTH_GOOGLE_ID || "").trim(),
            client_secret: (env.AUTH_GOOGLE_SECRET || "").trim(),
            code,
            code_verifier: stRow.verifier,
            grant_type: "authorization_code",
            redirect_uri: redirectUri,
          }),
        });
        if (!tokRes.ok) throw new Error("Google token exchange failed");
        const tokData = await tokRes.json();
        const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
          headers: { Authorization: `Bearer ${tokData.access_token}` },
        });
        if (!infoRes.ok) throw new Error("Could not fetch Google profile");
        const profile = await infoRes.json();
        const email = String(profile.email || "").trim().toLowerCase();
        if (!email) throw new Error("Google account did not provide an email address");
        assertAllowedEmail(env, email);

        let user = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
        let userId;
        if (user) {
          userId = user.id;
          await env.DB.prepare("UPDATE users SET google_sub = COALESCE(google_sub, ?), name = COALESCE(name, ?) WHERE id = ?")
            .bind(profile.sub || null, profile.name || null, userId)
            .run();
        } else {
          userId = `usr_${randomHex(12)}`;
          await env.DB.prepare("INSERT INTO users (id, email, name, google_sub, created_at) VALUES (?, ?, ?, ?, ?)")
            .bind(userId, email, profile.name || null, profile.sub || null, Date.now())
            .run();
        }

        const sessionToken = await createSession(env, userId);
        return new Response(null, {
          status: 302,
          headers: {
            Location: `${url.origin}/`,
            "Set-Cookie": sessionCookieHeader(sessionToken, isHttps),
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Google sign-in failed";
        return Response.redirect(`${url.origin}/?auth_error=${encodeURIComponent(msg)}`, 302);
      }
    }

    if (pathname === "/api/auth/signout" && request.method === "POST") {
      const cookies = parseCookies(request);
      if (cookies[SESSION_COOKIE]) {
        const hash = await sha256Hex(cookies[SESSION_COOKIE]);
        await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(hash).run();
      }
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookieHeader("", isHttps, true) });
    }

    // --- Authenticated API routes ---
    if (pathname.startsWith("/api/")) {
      const user = await getSessionUser(request, env);
      if (!user) return json({ error: "Not authenticated" }, 401);

      if (pathname === "/api/reactions" && request.method === "GET") {
        const res = await env.DB.prepare(
          "SELECT * FROM reactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 500",
        )
          .bind(user.id)
          .all();
        return json((res.results || []).map((r) => hydrateRow(r, env, url.origin)));
      }

      if (pathname === "/api/reactions/check-hashes" && request.method === "POST") {
        const body = await request.json();
        const hashes = Array.from(new Set(Array.isArray(body.hashes) ? body.hashes : [])).slice(0, 100).filter(Boolean);
        if (hashes.length === 0) return json([]);
        const placeholders = hashes.map(() => "?").join(",");
        const res = await env.DB.prepare(
          `SELECT id, content_hash FROM reactions WHERE user_id = ? AND content_hash IN (${placeholders})`,
        )
          .bind(user.id, ...hashes)
          .all();
        return json((res.results || []).map((r) => ({ contentHash: r.content_hash, reactionId: r.id })));
      }

      if (pathname === "/api/reactions/upload" && request.method === "POST") {
        const form = await request.formData();
        const file = form.get("file");
        if (!file || typeof file.arrayBuffer !== "function") return json({ error: "Missing file" }, 400);
        const thumb = form.get("thumbnail");
        const bytes = new Uint8Array(await file.arrayBuffer());
        const mediaType = String(form.get("mediaType") || detectMediaType(file.type, file.name) || "image");
        const mimeType = String(form.get("mimeType") || file.type || "image/png");
        const thumbBytes = thumb && typeof thumb.arrayBuffer === "function" ? new Uint8Array(await thumb.arrayBuffer()) : null;
        const thumbMime = thumb && thumb.type ? thumb.type : "image/webp";

        const outcome = await saveMediaToVault(env, ctx, {
          userId: user.id,
          bytes,
          mimeType,
          mediaType,
          thumbBytes,
          thumbMime,
          contentHash: String(form.get("contentHash") || "") || undefined,
          fileName: String(form.get("fileName") || file.name || ""),
          userNotes: String(form.get("userNotes") || ""),
          sfw: String(form.get("sfw") || "true") !== "false",
        });
        return json(outcome);
      }

      if (pathname === "/api/reactions/reindex-missing" && request.method === "POST") {
        const res = await env.DB.prepare(
          "SELECT id FROM reactions WHERE user_id = ? AND media_type != 'video' AND status IN ('failed', 'skipped')",
        )
          .bind(user.id)
          .all();
        const targets = res.results || [];
        for (const t of targets) {
          await env.DB.prepare("UPDATE reactions SET status = 'indexing', error_message = NULL WHERE id = ?").bind(t.id).run();
          ctx.waitUntil(indexReaction(env, t.id, false));
        }
        return json({ scheduled: targets.length });
      }

      const rxMatch = pathname.match(/^\/api\/reactions\/([^/]+)(\/(used|reindex))?$/);
      if (rxMatch) {
        const id = decodeURIComponent(rxMatch[1]);
        const sub = rxMatch[3] || "";
        const doc = await env.DB.prepare("SELECT * FROM reactions WHERE id = ? AND user_id = ?").bind(id, user.id).first();
        if (!doc) return json({ error: "Reaction not found" }, 404);

        if (sub === "used" && request.method === "POST") {
          await env.DB.prepare("UPDATE reactions SET use_count = use_count + 1, last_used_at = ? WHERE id = ?")
            .bind(Date.now(), id)
            .run();
          return json({ ok: true });
        }

        if (sub === "reindex" && request.method === "POST") {
          await env.DB.prepare("UPDATE reactions SET status = 'indexing', error_message = NULL WHERE id = ?").bind(id).run();
          ctx.waitUntil(indexReaction(env, id, false));
          return json({ ok: true });
        }

        if (!sub && request.method === "PATCH") {
          const body = await request.json();
          const nextNotes = body.userNotes !== undefined ? String(body.userNotes).trim() : (doc.user_notes || "");
          const notesChanged = body.userNotes !== undefined && nextNotes !== (doc.user_notes || "");
          const nextSfw = body.sfw !== undefined ? (body.sfw ? 1 : 0) : doc.sfw;
          const nextFav = body.favorite !== undefined ? (body.favorite ? 1 : 0) : doc.favorite;
          let searchText = doc.search_text;
          if (notesChanged) {
            const stRes = bloodCall(OP_BUILD_SEARCH_TEXT, {
              aiCaption: doc.ai_caption || "",
              aiVibes: doc.ai_vibes || "",
              aiOcrText: doc.ai_ocr_text || "",
              userNotes: nextNotes,
              sourceText: doc.source_text || "",
              sourceAuthor: doc.source_author || "",
              fileName: doc.file_name || "",
              fallbackMediaType: doc.media_type,
            });
            searchText = stRes.searchText || doc.media_type;
          }
          await env.DB.prepare(
            "UPDATE reactions SET user_notes = ?, sfw = ?, favorite = ?, search_text = ? WHERE id = ?",
          )
            .bind(nextNotes || null, nextSfw, nextFav, searchText, id)
            .run();
          if (notesChanged) {
            ctx.waitUntil(indexReaction(env, id, Boolean(doc.ai_caption || doc.media_type === "video")));
          }
          return json({ ok: true });
        }

        if (!sub && request.method === "DELETE") {
          const keys = [doc.r2_key, doc.r2_thumbnail_key].filter(Boolean);
          if (keys.length > 0) await env.MEDIA.delete(keys);
          await env.DB.prepare("DELETE FROM reaction_embeddings WHERE reaction_id = ?").bind(id).run();
          await env.DB.prepare("DELETE FROM reactions WHERE id = ?").bind(id).run();
          return json({ ok: true });
        }
      }

      if (pathname === "/api/search" && request.method === "POST") {
        const body = await request.json();
        const query = String(body.query || "").trim();
        const limit = Math.min(Number(body.limit || 64), 80);
        if (!query) return json({ results: [], mode: "empty" });

        let queryEmbedding = [];
        if (isAiConfigured(env)) {
          try {
            queryEmbedding = await embedText(env, query);
          } catch {
            queryEmbedding = [];
          }
        }

        const rowsRes = await env.DB.prepare(
          `SELECT r.*, e.embedding
           FROM reactions r
           LEFT JOIN reaction_embeddings e ON e.reaction_id = r.id
           WHERE r.user_id = ?`,
        )
          .bind(user.id)
          .all();

        const rows = rowsRes.results || [];
        const byId = new Map();
        const candidates = rows.map((r) => {
          byId.set(r.id, r);
          return {
            id: r.id,
            searchText: r.search_text || "",
            embedding: queryEmbedding.length > 0 && r.embedding ? blobToFloatArray(r.embedding) : [],
          };
        });

        // Hybrid cosine + keyword RRF ranking executed directly in Blood WASM
        const ranked = bloodCall(OP_RANK_SEARCH, {
          query,
          queryEmbedding,
          limit,
          candidates,
        });

        const results = (ranked.ids || [])
          .map((id) => byId.get(id))
          .filter(Boolean)
          .map((r) => hydrateRow(r, env, url.origin));
        return json({ results, mode: ranked.mode || "keyword" });
      }

      if (pathname === "/api/import/x" && request.method === "POST") {
        try {
          const body = await request.json();
          const rawUrl = String(body.url || "").trim();
          const out = await runUrlImport(env, ctx, {
            userId: user.id,
            rawUrl,
            userNotes: body.userNotes || "",
            sfw: body.sfw !== false,
          });
          return json(out);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : "Import failed" }, 400);
        }
      }

      if (pathname === "/api/settings" && request.method === "GET") {
        const sRow = await env.DB.prepare("SELECT * FROM user_settings WHERE user_id = ?").bind(user.id).first();
        const counts = await env.DB.prepare(
          `SELECT
             COUNT(*) AS total,
             SUM(CASE WHEN media_type != 'video' AND status IN ('failed', 'skipped') THEN 1 ELSE 0 END) AS unindexed
           FROM reactions WHERE user_id = ?`,
        )
          .bind(user.id)
          .first();
        return json({
          ingestToken: sRow?.ingest_token || null,
          rotatedAt: sRow?.rotated_at || null,
          aiConfigured: isAiConfigured(env),
          siteUrl: url.origin,
          totalReactions: Number(counts?.total || 0),
          unindexedCount: Number(counts?.unindexed || 0),
        });
      }

      if (pathname === "/api/settings/token" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const rotate = Boolean(body.rotate);
        const existing = await env.DB.prepare("SELECT * FROM user_settings WHERE user_id = ?").bind(user.id).first();
        if (existing && !rotate) return json({ ingestToken: existing.ingest_token });
        const token = `rv_${randomHex(24)}`;
        const now = Date.now();
        if (existing) {
          await env.DB.prepare("UPDATE user_settings SET ingest_token = ?, rotated_at = ? WHERE user_id = ?")
            .bind(token, now, user.id)
            .run();
        } else {
          await env.DB.prepare("INSERT INTO user_settings (user_id, ingest_token, created_at, rotated_at) VALUES (?, ?, ?, ?)")
            .bind(user.id, token, now, now)
            .run();
        }
        return json({ ingestToken: token });
      }

      return json({ error: "Not found" }, 404);
    }

    // 5. Fallback to Cloudflare Workers Static Assets (SPA)
    return env.ASSETS.fetch(request);
  },
};
