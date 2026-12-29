/**
 * Reaction Vault — Cloudflare Worker Async I/O Host
 * Routing, cookie/token parsing, Google profile checks, Google OAuth URLs, D1 row hydration,
 * hybrid search ranking, X/Twitter extraction, AI vision JSON parsing, filenames, R2 keys,
 * media sniffing, and search text composition all run in compiled Blood WebAssembly (`worker/server.wasm`).
 * This file only bridges Cloudflare Workers I/O (D1 SQLite, R2 bucket, Web Crypto, outbound fetch).
 */

import serverWasm from "./server.wasm";
import { enrich, enrichRoute, recordError, tracedFetchHandler, tracedScheduledHandler, unitOfWork } from "./telemetry.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

const OP_RANK_SEARCH = 1;
const OP_PARSE_X_URL = 2;
const OP_EXTRACT_FXTWITTER = 3;
const OP_EXTRACT_SYNDICATION = 4;
const OP_BUILD_FILENAME = 5;
const OP_R2_KEY = 6;
const OP_BUILD_SEARCH_TEXT = 7;
const OP_EXTRACT_URL = 8;
const OP_ROUTE_REQUEST = 9;
const OP_CHECK_GOOGLE_PROFILE = 10;
const OP_BUILD_GOOGLE_AUTH_URL = 11;
const OP_HYDRATE_ROWS = 12;
const OP_PARSE_VISION = 13;
const OP_SNIFF_MEDIA = 14;

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_VIDEO_BYTES = 12 * 1024 * 1024;
const MAX_CONVERT_BYTES = 20 * 1024 * 1024;
const MAX_REACTIONS_PER_USER = 5000;
const MAX_NEW_REACTIONS_PER_DAY = 500;
const SESSION_COOKIE = "rv_session";
const OAUTH_COOKIE = "rv_oauth";
const OAUTH_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const IMAGE_MODEL = "anthropic/claude-haiku-5.5"; // through AI Gateway
const VIDEO_MODEL = "gemini-3.5-flash-lite"; // from Google; also the backup for images
const EMBEDDING_DIMS = 768;
const EMBEDDING_BYTES = EMBEDDING_DIMS * 4;

const DAY_MS = 24 * 60 * 60 * 1000;
const TRASH_TTL_MS = 30 * DAY_MS;
const BACKUP_TTL_MS = 30 * DAY_MS;
const INDEX_STALE_MS = 5 * 60 * 1000;
const MAX_INDEX_ATTEMPTS = 3;
const DAILY_CRON = "17 3 * * *";

/** An expected failure whose message is safe and useful to show to the person using the app. */
class UserError extends Error {
  constructor(refusal, message, status = 400) {
    super(message);
    this.refusal = refusal; // a fixed code for telemetry
    this.status = status;
  }
}

/** A failure of something the app depends on, with a fixed code for telemetry. */
class DependencyError extends Error {
  constructor(failure, message) {
    super(message);
    this.failure = failure;
  }
}

/** Runs `fn` over `items` with a fixed number of workers. */
async function forEachLimit(items, limit, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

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
  const bytes = payload instanceof Uint8Array ? payload : enc.encode(typeof payload === "string" ? payload : JSON.stringify(payload));
  const inPtr = bytes.length > 0 ? ex.blood_alloc(bytes.length, 16) >>> 0 : 0;
  if (inPtr) new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
  const outLen = ex.server_call(serverHandle, op >>> 0, inPtr, bytes.length) >>> 0;
  if (inPtr) ex.blood_free(inPtr, bytes.length);
  if (outLen === 0) throw new Error(`server.wasm op ${op} returned nothing`);
  const outPtr = ex.blood_alloc(outLen, 16) >>> 0;
  const written = ex.server_read_result(serverHandle, outPtr, outLen) >>> 0;
  const text = dec.decode(new Uint8Array(ex.memory.buffer, outPtr, written));
  ex.blood_free(outPtr, outLen);
  const result = JSON.parse(text);
  if (result.wasmError) throw new Error(`server.wasm op ${op}: ${result.wasmError}`);
  return result;
}

// --- Web Crypto & Binary Helpers (I/O primitives unavailable in wasm32) ---

const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const randomHex = (n) => bytesToHex(crypto.getRandomValues(new Uint8Array(n)));
const sha256Hex = async (d) => bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", typeof d === "string" ? enc.encode(d) : d)));
const base64Url = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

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
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Ingest-Token, X-File-Name, X-Notes",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  });

const hydrateRows = (rows, env, origin) =>
  bloodCall(OP_HYDRATE_ROWS, { rows: rows || [], r2PublicUrl: (env.R2_PUBLIC_URL || "").trim(), origin }).rows || [];

const floatArrayToBlob = (nums) => new Uint8Array(new Float32Array(nums).buffer);

/** A stored embedding as raw f32le bytes, or null when missing or from another model size. */
function embeddingBytes(blob) {
  const bytes = blob ? new Uint8Array(blob) : null;
  return bytes?.byteLength === EMBEDDING_BYTES ? bytes : null;
}

const suffixSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];

/** Identifies media from its bytes; declared types are attacker-controlled. */
function sniffMedia(bytes) {
  const res = bloodCall(OP_SNIFF_MEDIA, { head: Array.from(bytes.subarray(0, 16)) });
  return res.ok ? res : null;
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

/** Keeps people who use the app signed in; only sessions idle for the whole TTL expire. */
async function renewSession(env, token) {
  await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?").bind(Date.now() + SESSION_TTL_MS, await sha256Hex(token)).run();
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
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
        body: JSON.stringify({ model: "models/gemini-embedding-001", content: { parts: [{ text }] }, outputDimensionality: EMBEDDING_DIMS }),
      },
    );
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.embedding?.values)) {
        enrich("ai.embedding_provider", "gemini");
        return data.embedding.values;
      }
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
      if (Array.isArray(data?.data?.[0]?.embedding)) {
        enrich("ai.embedding_provider", "ai_gateway");
        return data.data[0].embedding;
      }
    }
  }
  throw new DependencyError("embedding_failed", "Embedding request failed");
}

const VISION_SCHEMA = {
  type: "object",
  properties: {
    shortSlug: { type: "string" }, caption: { type: "string" }, ocrText: { type: "string" }, vibes: { type: "string" }, sfw: { type: "boolean" },
  },
  required: ["shortSlug", "caption", "ocrText", "vibes", "sfw"],
  additionalProperties: false,
};

/** Asks Claude about an image. Empty when it can't answer. */
async function askClaude(env, { b64, mimeType }, prompt) {
  const key = (env.AI_GATEWAY_API_KEY || "").trim();
  if (!key) return "";
  const res = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: IMAGE_MODEL,
      max_tokens: 2000,
      response_format: { type: "json_schema", json_schema: { name: "reaction", schema: VISION_SCHEMA } },
      messages: [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: `data:${mimeType};base64,${b64}` } }] }],
    }),
  });
  if (!res.ok) return "";
  const message = (await res.json())?.choices?.[0]?.message;
  if (!message?.content) return "";
  const routing = message.provider_metadata?.gateway?.routing;
  const attempts = routing?.modelAttempts?.flatMap((m) => m.providerAttempts ?? []) ?? routing?.attempts;
  enrich("ai.gateway_credential", attempts?.findLast((a) => a.success)?.credentialType);
  enrich("ai.vision_provider", "ai_gateway");
  return message.content;
}

/** Asks Gemini about an image or a video. Empty when it can't answer. */
async function askGemini(env, { b64, mimeType }, prompt) {
  const key = (env.GOOGLE_GENERATIVE_AI_API_KEY || "").trim();
  if (!key) return "";
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${VIDEO_MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: b64 } }] }],
      generationConfig: { responseMimeType: "application/json" },
    }),
  });
  if (!res.ok) return "";
  const text = (await res.json())?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (text) enrich("ai.vision_provider", "gemini");
  return text;
}

async function fetchVisionRawJson(env, { bytes, mimeType, isStill }, sourceText) {
  const isVideo = mimeType.startsWith("video/");
  const prompt =
    (isVideo ? "This is a short reaction video. " : isStill ? "This is a still frame from an animated reaction. " : "") +
    "Analyze this reaction image or meme for a personal reaction search library. " +
    "Focus on why someone would reply with it in chat (Teams, X, iMessage) and include meme template names, facial expressions, text in the image, and colloquial vibes." +
    (sourceText ? `\nOriginal post caption for extra context: "${sourceText}"` : "") +
    '\nReturn strictly JSON with keys: {"shortSlug":"2-4 lowercase hyphenated words","caption":"1-2 sentences","ocrText":"visible text or empty string","vibes":"8-14 comma-separated emotions/slang/situations","sfw":true}';
  const media = { b64: bytesToBase64(bytes), mimeType };
  // Claude writes the better captions but cannot watch video
  const raw = (!isVideo && (await askClaude(env, media, prompt).catch(() => ""))) || (await askGemini(env, media, prompt));
  if (!raw) throw new DependencyError("vision_failed", "Vision analysis request failed");
  return raw;
}

/** A small still of a GIF, made by Cloudflare Images. Null when it can't, so saving never depends on it. */
async function gifStill(env, bytes) {
  if (!env.IMAGES || bytes.byteLength > MAX_CONVERT_BYTES) return null;
  try {
    const out = await env.IMAGES.input(new Response(bytes).body)
      .transform({ width: 360, fit: "scale-down" })
      .output({ format: "image/webp", quality: 85, anim: false });
    return new Uint8Array(await out.response().arrayBuffer());
  } catch {
    return null;
  }
}

/** Picks what the vision model should look at: the still when there is one, else the file itself. */
async function loadVisionInput(env, row) {
  const isVideoFile = row.mime_type.startsWith("video/");
  // The vision models do not read animation in GIF files, so those are tagged from their still too
  const useStill = row.media_type !== "image" && row.r2_thumbnail_key;
  const key = useStill ? row.r2_thumbnail_key : row.r2_key;
  const obj = key ? await env.MEDIA.get(key) : null;
  if (!obj) return null;
  if (isVideoFile && !useStill && (obj.size > MAX_INLINE_VIDEO_BYTES || !env.GOOGLE_GENERATIVE_AI_API_KEY)) return null;
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const mimeType = sniffMedia(bytes)?.mimeType || row.mime_type;
  const still = mimeType === "image/gif" ? await gifStill(env, bytes) : null;
  if (still) return { bytes: still, mimeType: "image/webp", isStill: true };
  return { bytes, mimeType, isStill: Boolean(useStill) };
}

const QUEUED = "status = 'indexing', error_message = NULL, index_started_at = 0, index_attempts = 0";

/**
 * Runs one queued indexing job. Claiming is atomic, so a request and the cron sweep never do the
 * same job twice, and every write checks the claim so an outdated run cannot overwrite newer data.
 */
const indexReaction = unitOfWork("index_reaction", async (env, reactionId) => {
  enrich("reaction.id", reactionId);
  const claim = Date.now();
  const row = await env.DB.prepare(
    `UPDATE reactions SET index_started_at = ?, index_attempts = index_attempts + 1
     WHERE id = ? AND status = 'indexing' AND index_started_at < ? AND deleted_at IS NULL RETURNING *`,
  ).bind(claim, reactionId, claim - INDEX_STALE_MS).first();
  if (!row) {
    enrich("index.outcome", "not_claimed");
    return;
  }
  enrich("index.job", row.index_job);
  enrich("index.attempt", row.index_attempts);
  enrich("actor.id", row.user_id);

  const finish = (status, message) => {
    enrich("index.outcome", status);
    return env.DB.prepare("UPDATE reactions SET status = ?, error_message = ? WHERE id = ? AND index_started_at = ?")
      .bind(status, message, reactionId, claim).run();
  };

  if (row.index_attempts > MAX_INDEX_ATTEMPTS) {
    recordError(new DependencyError("index_interrupted", "Indexing was interrupted on every attempt"));
    return finish("failed", "Indexing kept getting interrupted. Try re-indexing this item.");
  }
  if (!isAiConfigured(env)) {
    return finish("skipped", "Add GOOGLE_GENERATIVE_AI_API_KEY or AI_GATEWAY_API_KEY secret to enable AI tagging.");
  }

  try {
    let aiCaption = row.ai_caption || "";
    let aiOcrText = row.ai_ocr_text || "";
    let aiVibes = row.ai_vibes || "";
    let sfw = Boolean(row.sfw);
    let fileName = row.file_name || "";
    let searchText = "";

    const input = row.index_job === "embed" && (aiCaption || row.ai_edited) ? null : await loadVisionInput(env, row);
    enrich("index.input", !input ? "text" : input.isStill ? "still" : "file");
    if (input) {
      const parsed = bloodCall(OP_PARSE_VISION, {
        rawJson: await fetchVisionRawJson(env, input, row.source_text || ""),
        mimeType: row.mime_type,
        mediaType: row.media_type,
        fallbackFileName: fileName,
        userNotes: row.user_notes || "",
        sourceText: row.source_text || "",
        sourceAuthor: row.source_author || "",
        defaultSfw: sfw,
        suffixSeed: suffixSeed(),
      });
      if (!parsed.ok) throw new DependencyError("vision_unreadable", "Could not parse vision model response");
      ({ aiCaption, aiOcrText, aiVibes, sfw, fileName, searchText } = parsed);
    } else {
      ({ searchText } = bloodCall(OP_BUILD_SEARCH_TEXT, {
        aiCaption,
        aiVibes,
        aiOcrText,
        userNotes: row.user_notes || "",
        sourceText: row.source_text || "",
        sourceAuthor: row.source_author || "",
        fileName,
        fallbackMediaType: row.media_type,
      }));
    }

    const vec = await embedText(env, searchText);
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE reactions SET file_name = ?, ai_caption = ?, ai_ocr_text = ?, ai_vibes = ?, sfw = COALESCE(sfw_override, ?),
           search_text = ?, status = 'ready', error_message = NULL
         WHERE id = ? AND index_started_at = ?`,
      ).bind(fileName || null, aiCaption || null, aiOcrText || null, aiVibes || null, sfw ? 1 : 0, searchText, reactionId, claim),
      env.DB.prepare(
        `INSERT OR REPLACE INTO reaction_embeddings (reaction_id, user_id, embedding)
         SELECT id, user_id, ? FROM reactions WHERE id = ? AND index_started_at = ?`,
      ).bind(floatArrayToBlob(vec), reactionId, claim),
    ]);
    enrich("index.outcome", "ready");
  } catch (err) {
    recordError(err);
    await finish("failed", (err instanceof Error ? err.message : String(err)).slice(0, 240));
  }
});

/** Finishes queued jobs and retries interrupted ones. */
const sweepIndexQueue = unitOfWork("sweep_index_queue", async (env, { userId = null, limit = 40 } = {}) => {
  const { results } = await env.DB.prepare(
    `SELECT id FROM reactions WHERE status = 'indexing' AND index_started_at < ?1 AND deleted_at IS NULL
       AND (?2 IS NULL OR user_id = ?2) ORDER BY index_started_at LIMIT ?3`,
  ).bind(Date.now() - INDEX_STALE_MS, userId, limit).all();
  // Each job can hold a 25 MB file plus its base64 copy, and an isolate has 128 MB
  enrich("queue.due_count", results.length);
  await forEachLimit(results, 2, (r) => indexReaction(env, r.id));
});

// --- Trash, purge & backup ---

/** Permanently removes trashed reactions older than `cutoff`. Media keys are recorded first so an interrupted purge resumes. */
const purgeTrash = unitOfWork("purge_trash", async (env, cutoff) => {
  let purged = 0;
  for (;;) {
    const { results } = await env.DB.prepare(
      "SELECT id, r2_key, r2_thumbnail_key FROM reactions WHERE deleted_at <= ? LIMIT 200",
    ).bind(cutoff).all();
    if (!results.length) break;
    const ids = JSON.stringify(results.map((r) => r.id));
    const keys = JSON.stringify(results.flatMap((r) => [r.r2_key, r.r2_thumbnail_key]).filter(Boolean));
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO purged_media (key, purged_at) SELECT value, ? FROM json_each(?)").bind(Date.now(), keys),
      env.DB.prepare("DELETE FROM reaction_embeddings WHERE reaction_id IN (SELECT value FROM json_each(?))").bind(ids),
      env.DB.prepare("DELETE FROM reactions WHERE id IN (SELECT value FROM json_each(?))").bind(ids),
    ]);
    purged += results.length;
  }
  enrich("purge.reaction_count", purged);
  await deletePurgedMedia(env);
});

async function deletePurgedMedia(env) {
  const { results } = await env.DB.prepare("SELECT key FROM purged_media WHERE media_deleted = 0 LIMIT 1000").all();
  enrich("purge.media_count", results.length);
  if (!results.length) return;
  const keys = results.map((r) => r.key);
  await env.MEDIA.delete(keys);
  await env.DB.prepare("UPDATE purged_media SET media_deleted = 1 WHERE key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(keys)).run();
}

const deleteExpiredBackupMedia = unitOfWork("delete_expired_backup_media", async (env) => {
  const { results } = await env.DB.prepare("SELECT key FROM purged_media WHERE media_deleted = 1 AND purged_at < ? LIMIT 1000")
    .bind(Date.now() - BACKUP_TTL_MS).all();
  enrich("purge.backup_count", results.length);
  if (!results.length) return;
  const keys = results.map((r) => r.key);
  await env.BACKUP.delete(keys);
  await env.DB.prepare("DELETE FROM purged_media WHERE key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(keys)).run();
});

const backupReaction = unitOfWork("backup_reaction", async (env, row) => {
  enrich("reaction.id", row.id);
  let missing = 0;
  for (const key of [row.r2_key, row.r2_thumbnail_key].filter(Boolean)) {
    const obj = await env.MEDIA.get(key);
    if (obj) await env.BACKUP.put(key, obj.body, { httpMetadata: obj.httpMetadata });
    else missing++;
  }
  enrich("backup.missing_count", missing);
  await env.DB.prepare("UPDATE reactions SET backed_up_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
});

/** Copies media that has no backup yet. */
const backupMedia = unitOfWork("backup_media", async (env) => {
  const { results } = await env.DB.prepare(
    "SELECT id, r2_key, r2_thumbnail_key FROM reactions WHERE backed_up_at IS NULL ORDER BY created_at LIMIT 40",
  ).all();
  enrich("backup.due_count", results.length);
  await forEachLimit(results, 4, (row) => backupReaction(env, row));
});

const sqlLiteral = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

/** Writes a restorable SQL dump. Sessions are left out; embeddings are rebuilt after a restore. */
const backupDatabase = unitOfWork("backup_database", async (env) => {
  const lines = [];
  for (const table of ["users", "user_settings", "reactions", "purged_media"]) {
    let after = 0;
    for (;;) {
      const { results } = await env.DB.prepare(`SELECT rowid AS _rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 500`).bind(after).all();
      if (!results.length) break;
      after = results[results.length - 1]._rowid;
      for (const { _rowid, ...row } of results) {
        lines.push(`INSERT OR IGNORE INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(sqlLiteral).join(", ")});`);
      }
    }
  }
  lines.push(`UPDATE reactions SET ${QUEUED}, index_job = 'embed' WHERE status = 'ready' AND id NOT IN (SELECT reaction_id FROM reaction_embeddings);`);
  enrich("dump.statement_count", lines.length);
  await env.BACKUP.put(`db/${new Date().toISOString().slice(0, 10)}.sql`, lines.join("\n"));
});

const deleteExpiredSessions = unitOfWork("delete_expired_sessions", async (env) => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(Date.now()),
    env.DB.prepare("DELETE FROM oauth_states WHERE created_at < ?").bind(Date.now() - OAUTH_TTL_MS),
  ]);
});

/** Runs independent jobs so one failure cannot block the rest, then fails the cron run if any did. */
async function runJobs(jobs) {
  const failed = [];
  for (const job of jobs) {
    try {
      await job();
    } catch (err) {
      failed.push(err);
    }
  }
  if (failed.length) throw new AggregateError(failed, `${failed.length} scheduled job(s) failed`);
}

// --- Media Storage & X Importer I/O ---

const saveMediaToVault = unitOfWork("save_reaction", async (env, ctx, params) => {
  const { userId, bytes, fileName, userNotes, sfw, sourceUrl, sourceAuthor, sourceText, width, height } = params;
  if (bytes.byteLength > MAX_MEDIA_BYTES) throw new UserError("file_too_large", "Media file exceeds the 25 MB limit.", 413);
  const sniffed = sniffMedia(bytes);
  if (!sniffed) throw new UserError("unsupported_file", "That file isn't a supported image, GIF, or video.", 415);
  const { mimeType } = sniffed;
  enrich("actor.id", userId);
  enrich("media.mime_type", mimeType);
  enrich("media.bytes", bytes.byteLength);
  // X serves its "GIFs" as silent mp4 files
  const mediaType = params.isGif && sniffed.mediaType === "video" ? "gif" : sniffed.mediaType;

  const now = Date.now();
  const contentHash = await sha256Hex(bytes);
  const existing = await env.DB.prepare(
    "SELECT id, deleted_at FROM reactions WHERE user_id = ? AND content_hash = ? AND (deleted_at IS NULL OR deleted_at > ?) ORDER BY deleted_at LIMIT 1",
  ).bind(userId, contentHash, now - TRASH_TTL_MS).first();
  if (existing) enrich("reaction.id", existing.id);
  if (existing && !existing.deleted_at) {
    enrich("save.outcome", "duplicate");
    return { kind: "duplicate", id: existing.id };
  }
  if (existing) {
    enrich("save.outcome", "restored");
    await env.DB.prepare("UPDATE reactions SET deleted_at = NULL WHERE id = ?").bind(existing.id).run();
    return { kind: "created", id: existing.id };
  }

  const usage = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(created_at > ?) AS recent FROM reactions WHERE user_id = ?")
    .bind(now - DAY_MS, userId).first();
  if (usage.total >= MAX_REACTIONS_PER_USER) throw new UserError("vault_full", `Your vault is full (${MAX_REACTIONS_PER_USER} reactions).`, 429);
  if (usage.recent >= MAX_NEW_REACTIONS_PER_DAY) throw new UserError("daily_limit", "You've reached today's limit for new reactions. Try again tomorrow.", 429);

  const prefix = (env.R2_KEY_PREFIX || "prod").trim();
  const r2Key = bloodCall(OP_R2_KEY, { prefix, userId, mimeType, uuid: crypto.randomUUID() }).key;
  await env.MEDIA.put(r2Key, bytes, { httpMetadata: { contentType: mimeType, cacheControl: IMMUTABLE_CACHE } });

  let r2ThumbnailKey = null;
  const thumbBytes = params.thumbBytes?.byteLength ? params.thumbBytes : mimeType === "image/gif" ? await gifStill(env, bytes) : null;
  enrich("media.still", params.thumbBytes?.byteLength ? "uploaded" : mimeType !== "image/gif" ? "none" : thumbBytes ? "made" : "failed");
  const thumbMedia = thumbBytes ? sniffMedia(thumbBytes) : null;
  if (thumbMedia?.mediaType === "image") {
    r2ThumbnailKey = bloodCall(OP_R2_KEY, { prefix, userId, mimeType: thumbMedia.mimeType, suffix: "thumb", uuid: crypto.randomUUID() }).key;
    await env.MEDIA.put(r2ThumbnailKey, thumbBytes, { httpMetadata: { contentType: thumbMedia.mimeType, cacheControl: IMMUTABLE_CACHE } });
  }

  const finalName = bloodCall(OP_BUILD_FILENAME, {
    baseText: userNotes || sourceText || (fileName || "").replace(/\.[^.]*$/, ""),
    mimeType,
    mediaType,
    suffixSeed: suffixSeed(),
  }).fileName;

  const searchText =
    bloodCall(OP_BUILD_SEARCH_TEXT, {
      userNotes: userNotes || "",
      sourceText: sourceText || "",
      sourceAuthor: sourceAuthor || "",
      fileName: finalName,
      fallbackMediaType: mediaType,
    }).searchText || mediaType;

  const id = `rx_${randomHex(12)}`;
  await env.DB.prepare(
    `INSERT INTO reactions (
      id, user_id, r2_key, r2_thumbnail_key, content_hash, media_type, mime_type,
      file_name, width, height, source_url, source_author, source_text,
      user_notes, search_text, sfw, sfw_override, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'indexing', ?)`,
  ).bind(
    id, userId, r2Key, r2ThumbnailKey, contentHash, mediaType, mimeType, finalName,
    width ?? null, height ?? null, sourceUrl || null, sourceAuthor || null, sourceText || null,
    (userNotes || "").trim() || null, searchText,
    // The work-safe switch defaults to on, so only "off" is a deliberate choice
    sfw === false ? 0 : 1, sfw === false ? 0 : null, now,
  ).run();

  enrich("reaction.id", id);
  enrich("save.outcome", "created");
  ctx.waitUntil(indexReaction(env, id));
  return { kind: "created", id };
});

async function fetchRemote(url) {
  let res;
  try {
    res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  } catch {
    throw new UserError("link_unreachable", "Could not open that link.");
  }
  if (!res.ok) throw new UserError("link_unreachable", `Could not open that link (${res.status}).`);
  if (Number(res.headers.get("content-length") || "0") > MAX_MEDIA_BYTES) throw new UserError("file_too_large", "Media file exceeds the 25 MB limit.", 413);
  return res;
}

const downloadRemoteBytes = async (url) => new Uint8Array(await (await fetchRemote(url)).arrayBuffer());

/** The media a web page shares about itself (Tenor, GIPHY and most sites), preferring a GIF. */
function sharedMediaUrl(html, pageUrl) {
  const found = {};
  for (const [tag] of html.matchAll(/<meta\s[^>]*>/gi)) {
    const attr = (name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"))?.slice(1).find(Boolean);
    const name = (attr("property") || attr("name") || "").toLowerCase();
    const content = attr("content");
    if (/^(og:(image|video)(:secure_url)?|twitter:image)$/.test(name) && content) found[name] ??= content.replaceAll("&amp;", "&");
  }
  const image = found["og:image:secure_url"] || found["og:image"] || found["twitter:image"];
  const video = found["og:video:secure_url"] || found["og:video"];
  const isFile = (u, ext) => URL.canParse(u || "", pageUrl) && ext.test(new URL(u, pageUrl).pathname);
  const best = isFile(image, /\.gif$/i) ? image : isFile(video, /\.(mp4|webm|mov)$/i) ? video : image;
  if (!best || !URL.canParse(best, pageUrl)) return null;
  const url = new URL(best, pageUrl);
  return /^https?:$/.test(url.protocol) ? url.href : null;
}

/** Downloads a media link, or the media behind a link to a page. */
async function downloadLinkedMedia(rawUrl) {
  if (/^https?:\/\/(www\.|mobile\.)?(x|twitter)\.com\//i.test(rawUrl)) throw new UserError("not_a_post", "That X link isn't a post.");
  const res = await fetchRemote(rawUrl);
  if (!(res.headers.get("content-type") || "").includes("text/html")) {
    return { url: rawUrl, bytes: new Uint8Array(await res.arrayBuffer()) };
  }
  const url = sharedMediaUrl(await res.text(), rawUrl);
  if (!url) throw new UserError("no_media_at_link", "No image, GIF or video found at that link.");
  return { url, bytes: await downloadRemoteBytes(url) };
}

async function resolveTweetMedia(rawUrl) {
  const parsedRef = bloodCall(OP_PARSE_X_URL, rawUrl);
  enrich("import.source", parsedRef.valid ? "x_post" : "link");
  if (!parsedRef.valid) return { isX: false, extracted: null };

  let extracted = null;
  let lastReason = "";
  let networkFailed = false;
  let usedFallback = false;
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
    usedFallback = true;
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

  // The first source answers most lookups; more of the second means the first is breaking
  enrich("import.x_source", !extracted ? "none" : usedFallback ? "syndication" : "fxtwitter");
  if (extracted) return { isX: true, extracted };
  if (lastReason === "no_media") {
    throw new UserError("post_has_no_media", "That X post doesn't contain any photo, GIF, or video.");
  }
  if (lastReason === "private_or_deleted" || lastReason === "not_found") {
    throw new UserError("post_unavailable", "That X post is private, protected, or deleted.");
  }
  if (networkFailed) throw new UserError("x_unreachable", "Could not reach X right now. Try again in a moment.");
  throw new UserError("post_not_readable", "Could not find importable media on that X post.");
}

function fileNameFromUrl(rawUrl) {
  try {
    return decodeURIComponent(new URL(rawUrl).pathname.split("/").pop() || "");
  } catch {
    return "";
  }
}

async function runUrlImport(env, ctx, params) {
  const result = await importFromUrl(env, ctx, params);
  enrich("import.saved_count", result.importedCount);
  enrich("import.duplicate_count", result.duplicateCount);
  return result;
}

async function importFromUrl(env, ctx, { userId, rawUrl, userNotes, sfw, selectedIndices }) {
  const resolved = await resolveTweetMedia(rawUrl);
  if (resolved.isX) {
    const extracted = resolved.extracted;
    // Without an explicit pick, a /photo/N link means just that photo
    const linked = extracted.media[extracted.selectedIndex ?? -1];
    const picked = selectedIndices?.length
      ? extracted.media.filter((_, idx) => selectedIndices.includes(idx))
      : linked ? [linked] : extracted.media;
    if (picked.length === 0) throw new UserError("no_frame_selected", "Select at least one frame to import.");

    let importedCount = 0, duplicateCount = 0;
    const importedIds = [];
    const duplicateIds = [];
    for (const m of picked) {
      const thumbBytes = m.thumbnailUrl ? await downloadRemoteBytes(m.thumbnailUrl).catch(() => null) : null;
      const out = await saveMediaToVault(env, ctx, {
        userId, bytes: await downloadRemoteBytes(m.url), isGif: m.mediaType === "gif",
        thumbBytes, width: m.width || null, height: m.height || null,
        sourceUrl: extracted.canonicalUrl, sourceAuthor: extracted.author, sourceText: extracted.text, userNotes, sfw,
      });
      if (out.kind === "duplicate") { duplicateCount++; duplicateIds.push(out.id); }
      else { importedCount++; importedIds.push(out.id); }
    }
    return { importedCount, duplicateCount, importedIds, duplicateIds, author: extracted.author || null };
  }

  const linked = await downloadLinkedMedia(rawUrl);
  const out = await saveMediaToVault(env, ctx, {
    userId, bytes: linked.bytes, fileName: fileNameFromUrl(linked.url), sourceUrl: rawUrl, userNotes, sfw,
  });
  return {
    importedCount: out.kind === "created" ? 1 : 0,
    duplicateCount: out.kind === "duplicate" ? 1 : 0,
    importedIds: out.kind === "created" ? [out.id] : [],
    duplicateIds: out.kind === "duplicate" ? [out.id] : [],
    author: null,
  };
}

function ingestResult(res) {
  const n = res.importedCount;
  const message = n > 0 ? `Saved ${n} reaction${n === 1 ? "" : "s"}!` : res.duplicateCount > 0 ? "Already in your vault!" : "No new reactions saved.";
  return ingestJson({ ok: true, ...res, message });
}

function refuseIngest(refusal, message, status) {
  enrich("refusal", refusal);
  return ingestJson({ error: message }, status);
}

async function handleIngest(request, env, ctx, ingestToken) {
  if (request.method === "OPTIONS") return ingestJson({ ok: true });
  if (request.method !== "POST") return refuseIngest("method_not_allowed", "Method not allowed", 405);
  if (!ingestToken) return refuseIngest("missing_ingest_token", "Missing ingest token", 401);

  const settingsRow = await env.DB.prepare("SELECT user_id FROM user_settings WHERE ingest_token = ?").bind(ingestToken).first();
  if (!settingsRow) return refuseIngest("invalid_ingest_token", "Invalid ingest token", 401);
  const userId = settingsRow.user_id;
  enrich("actor.id", userId);
  const headerNotes = request.headers.get("x-notes") || "";
  const headerFileName = request.headers.get("x-file-name") || "";

  const importUrl = async (rawUrl, userNotes, sfw = true) => ingestResult(await runUrlImport(env, ctx, { userId, rawUrl, userNotes, sfw }));
  const saveFile = async (bytes, fileName, userNotes) => {
    const out = await saveMediaToVault(env, ctx, { userId, bytes, fileName, userNotes });
    return ingestResult({ importedCount: out.kind === "created" ? 1 : 0, duplicateCount: out.kind === "duplicate" ? 1 : 0 });
  };

  try {
    await requireCapacity(env, request, userId);
    const ct = (request.headers.get("content-type") || "").toLowerCase();
    enrich("ingest.body", ct.includes("application/json") ? "json" : ct.includes("multipart/form-data") ? "form" : "raw");
    if (ct.includes("application/json")) {
      const body = await readJson(request);
      const { url } = bloodCall(OP_EXTRACT_URL, String(body.url || body.text || ""));
      if (!url) throw new UserError("missing_url", "Missing url");
      return await importUrl(url, String(body.notes || headerNotes), body.sfw !== false);
    }
    if (ct.includes("multipart/form-data")) {
      const form = await request.formData();
      const file = form.get("file");
      const { url } = bloodCall(OP_EXTRACT_URL, String(form.get("url") || ""));
      const notes = String(form.get("notes") || headerNotes).trim();
      if (url) return await importUrl(url, notes);
      if (typeof file?.arrayBuffer !== "function") throw new UserError("missing_file", "No file or url provided");
      return await saveFile(new Uint8Array(await file.arrayBuffer()), file.name || headerFileName, notes);
    }

    // Shortcuts sends both shared links and shared files as a raw body
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.byteLength) throw new UserError("empty_body", "Empty request body");
    if (!sniffMedia(bytes) && bytes.byteLength < 4096) {
      const { url } = bloodCall(OP_EXTRACT_URL, dec.decode(bytes));
      if (url) return await importUrl(url, headerNotes);
    }
    return await saveFile(bytes, headerFileName, headerNotes);
  } catch (err) {
    recordError(err);
    if (err instanceof UserError) return ingestJson({ error: err.message }, err.status);
    return ingestJson({ error: "Could not save that. Try again in a moment." }, 500);
  }
}

/** Ranks the vault for a query. Embeddings travel to WASM as packed f32 bytes to keep memory flat. */
async function rankReactions(env, userId, query, limit) {
  const [rows, queryVec] = await Promise.all([
    env.DB.prepare("SELECT id, search_text, use_count, favorite FROM reactions WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC").bind(userId).all(),
    // Search still works on keywords when the AI provider is down
    isAiConfigured(env) ? embedText(env, query).catch((err) => {
      enrich("search.embedding_failure", err.failure || err.name);
      return null;
    }) : null,
  ]);
  enrich("search.candidate_count", rows.results.length);
  const pending = new Map(rows.results.map((r) => [
    r.id, { id: r.id, searchText: r.search_text, uses: r.use_count, favorite: Boolean(r.favorite) },
  ]));
  const candidates = [];
  const vectors = new Uint8Array(queryVec ? (pending.size + 1) * EMBEDDING_BYTES : 0);
  let used = 0;
  if (queryVec) {
    vectors.set(floatArrayToBlob(queryVec), 0);
    used = EMBEDDING_BYTES;
    let after = "";
    for (;;) {
      const { results } = await env.DB.prepare(
        "SELECT reaction_id, embedding FROM reaction_embeddings WHERE user_id = ? AND reaction_id > ? ORDER BY reaction_id LIMIT 250",
      ).bind(userId, after).all();
      if (!results.length) break;
      after = results[results.length - 1].reaction_id;
      for (const r of results) {
        const bytes = embeddingBytes(r.embedding);
        if (!bytes || !pending.has(r.reaction_id)) continue;
        vectors.set(bytes, used);
        used += EMBEDDING_BYTES;
        candidates.push({ ...pending.get(r.reaction_id), hasVector: true });
        pending.delete(r.reaction_id);
      }
    }
  }
  candidates.push(...pending.values());

  const head = enc.encode(JSON.stringify({ query, limit, dims: queryVec ? EMBEDDING_DIMS : 0, candidates }));
  const payload = new Uint8Array(4 + head.byteLength + used);
  new DataView(payload.buffer).setUint32(0, head.byteLength, true);
  payload.set(head, 4);
  payload.set(vectors.subarray(0, used), 4 + head.byteLength);
  return bloodCall(OP_RANK_SEARCH, payload);
}

async function readJson(request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") throw new UserError("invalid_json", "Expected a JSON body.");
  return body;
}

/** Guards the routes that cost storage or AI calls. */
async function requireCapacity(env, request, rateKey) {
  if (Number(request.headers.get("content-length") || "0") > MAX_MEDIA_BYTES + 2 * 1024 * 1024) {
    throw new UserError("file_too_large", "Media file exceeds the 25 MB limit.", 413);
  }
  if (env.RATE_LIMIT && !(await env.RATE_LIMIT.limit({ key: rateKey })).success) {
    throw new UserError("rate_limited", "Too many requests. Wait a minute and try again.", 429);
  }
}

const redirect = (location, cookies = []) => {
  const headers = new Headers({ Location: location });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
};

const RATE_LIMITED_ROUTES = new Set(["reactions_upload", "reactions_reindex_missing", "reaction_reindex", "search", "import_x", "import_x_preview"]);

export default {
  scheduled: tracedScheduledHandler(async (event, env) => {
    if (event.cron === DAILY_CRON) {
      await runJobs([
        () => backupDatabase(env),
        () => purgeTrash(env, Date.now() - TRASH_TTL_MS),
        () => deleteExpiredBackupMedia(env),
        () => deleteExpiredSessions(env),
      ]);
    } else {
      await runJobs([() => sweepIndexQueue(env), () => backupMedia(env), () => purgeTrash(env, 0)]);
    }
  }),

  fetch: tracedFetchHandler(async (request, env, ctx) => {
    try {
      return await handleRequest(request, env, ctx);
    } catch (err) {
      recordError(err);
      if (err instanceof UserError) return json({ error: err.message }, err.status);
      return json({ error: "Something went wrong. Try again in a moment." }, 500);
    }
  }),
};

async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const isHttps = url.protocol === "https:";
  const decision = bloodCall(OP_ROUTE_REQUEST, {
    method: request.method,
    pathname: url.pathname,
    cookieHeader: request.headers.get("cookie") || "",
    authHeader: request.headers.get("authorization") || "",
    xIngestToken: request.headers.get("x-ingest-token") || "",
  });

  enrichRoute(request.method, decision.route);

  if (decision.route === "assets") return env.ASSETS.fetch(request);
  if (decision.route === "ingest") return handleIngest(request, env, ctx, decision.ingestToken);

  if (decision.route === "media") {
    // Safari only plays video from servers that answer range requests.
    const wantsRange = request.method === "GET" && /^bytes=(\d+-\d*|-\d+)$/.test(request.headers.get("range") || "");
    let obj;
    try {
      obj = await env.MEDIA.get(decision.param, wantsRange ? { range: request.headers } : undefined);
    } catch (err) {
      if (!wantsRange) throw err;
      enrich("refusal", "range_not_satisfiable");
      return new Response("Range not satisfiable", { status: 416 });
    }
    if (!obj) {
      enrich("refusal", "media_not_found");
      return new Response("Not found", { status: 404 });
    }
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set("Cache-Control", IMMUTABLE_CACHE);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    headers.set("Accept-Ranges", "bytes");
    if (request.method === "HEAD") {
      headers.set("Content-Length", String(obj.size));
      await obj.body.cancel();
      return new Response(null, { headers });
    }
    if (wantsRange && obj.range) {
      const { offset = obj.size - obj.range.suffix, length = obj.size - offset } = obj.range;
      headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
      return new Response(obj.body, { status: 206, headers });
    }
    return new Response(obj.body, { headers });
  }

  if (decision.route === "auth_me") {
    const user = await getSessionUser(decision.sessionToken, env);
    enrich("auth.signed_in", Boolean(user));
    if (!user) return json({ user: null });
    enrich("actor.id", user.id);
    await renewSession(env, decision.sessionToken);
    return json({ user: { _id: user.id, email: user.email, name: user.name } }, 200, {
      "Set-Cookie": sessionCookieHeader(decision.sessionToken, isHttps),
    });
  }

  const oauthCookie = (value, maxAge) =>
    [`${OAUTH_COOKIE}=${value}`, "Path=/api/auth/google", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`, ...(isHttps ? ["Secure"] : [])].join("; ");
  const authFailed = (message) => redirect(`${url.origin}/?auth_error=${encodeURIComponent(message)}`, [oauthCookie("", 0)]);
  const authRefused = (refusal, message) => {
    enrich("refusal", refusal);
    return authFailed(message);
  };

  if (decision.route === "auth_google") {
    await requireCapacity(env, request, `ip:${request.headers.get("cf-connecting-ip") || "unknown"}`);
    const state = randomHex(16);
    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
    const g = bloodCall(OP_BUILD_GOOGLE_AUTH_URL, {
      clientId: env.AUTH_GOOGLE_ID || "", clientSecret: env.AUTH_GOOGLE_SECRET || "", origin: url.origin, state, challenge,
    });
    if (!g.ok) {
      recordError(new DependencyError("google_not_configured", "Google sign-in is not configured"));
      return redirect(g.redirectUrl);
    }
    await env.DB.prepare("INSERT INTO oauth_states (state, verifier, created_at) VALUES (?, ?, ?)").bind(state, verifier, Date.now()).run();
    return redirect(g.redirectUrl, [oauthCookie(state, OAUTH_TTL_MS / 1000)]);
  }

  if (decision.route === "auth_google_callback") {
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    if (!code || !state) return authRefused("sign_in_cancelled", "Google sign-in was cancelled.");
    // The state must come from this browser, or someone could sign you in to their account
    const cookieState = (request.headers.get("cookie") || "").match(/(?:^|;\s*)rv_oauth=([^;]*)/)?.[1];
    if (cookieState !== state) return authRefused("sign_in_state_mismatch", "Sign-in session expired. Please try again.");
    const stRow = await env.DB.prepare("SELECT verifier FROM oauth_states WHERE state = ?").bind(state).first();
    await env.DB.prepare("DELETE FROM oauth_states WHERE state = ? OR created_at < ?").bind(state, Date.now() - OAUTH_TTL_MS).run();
    if (!stRow) return authRefused("sign_in_expired", "Sign-in session expired. Please try again.");
    try {
      const tokRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: (env.AUTH_GOOGLE_ID || "").trim(), client_secret: (env.AUTH_GOOGLE_SECRET || "").trim(),
          code, code_verifier: stRow.verifier, grant_type: "authorization_code", redirect_uri: `${url.origin}/api/auth/google/callback`,
        }),
      });
      if (!tokRes.ok) throw new DependencyError("google_token_failed", "Google token exchange failed");
      const tokData = await tokRes.json();
      const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${tokData.access_token}` } });
      if (!infoRes.ok) throw new DependencyError("google_profile_failed", "Could not fetch Google profile");
      const profile = await infoRes.json();
      const chk = bloodCall(OP_CHECK_GOOGLE_PROFILE, {
        email: String(profile.email || ""),
        emailVerified: profile.email_verified === true || profile.email_verified === "true",
      });
      if (!chk.ok) throw new UserError("email_not_verified", chk.error);
      const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(chk.email).first();
      let userId;
      if (existing) {
        userId = existing.id;
        await env.DB.prepare("UPDATE users SET google_sub = COALESCE(google_sub, ?), name = COALESCE(name, ?) WHERE id = ?").bind(profile.sub || null, profile.name || null, userId).run();
      } else {
        userId = `usr_${randomHex(12)}`;
        await env.DB.prepare("INSERT INTO users (id, email, name, google_sub, created_at) VALUES (?, ?, ?, ?, ?)").bind(userId, chk.email, profile.name || null, profile.sub || null, Date.now()).run();
      }
      enrich("actor.id", userId);
      enrich("auth.new_user", !existing);
      return redirect(`${url.origin}/`, [sessionCookieHeader(await createSession(env, userId), isHttps), oauthCookie("", 0)]);
    } catch (err) {
      recordError(err);
      return authFailed(err instanceof Error ? err.message : "Google sign-in failed");
    }
  }

  if (decision.route === "auth_signout") {
    if (decision.sessionToken) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(decision.sessionToken)).run();
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookieHeader("", isHttps, true) });
  }

  // Authenticated API routes
  const user = await getSessionUser(decision.sessionToken, env);
  if (!user) throw new UserError("not_authenticated", "Not authenticated", 401);
  enrich("actor.id", user.id);
  if (RATE_LIMITED_ROUTES.has(decision.route)) await requireCapacity(env, request, user.id);

  if (decision.route === "reactions_list") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 200, 1), 500);
    const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
    const { results } = await env.DB.prepare(
      "SELECT * FROM reactions WHERE user_id = ? AND deleted_at IS NULL AND created_at < ? ORDER BY created_at DESC LIMIT ?",
    ).bind(user.id, before, limit + 1).all();
    const page = results.slice(0, limit);
    const hasMore = results.length > limit;
    enrich("list.result_count", page.length);
    return json({ items: hydrateRows(page, env, url.origin), hasMore, nextBefore: hasMore ? page[page.length - 1].created_at : null });
  }

  if (decision.route === "trash_list") {
    const { results } = await env.DB.prepare(
      "SELECT * FROM reactions WHERE user_id = ? AND deleted_at > ? ORDER BY deleted_at DESC LIMIT 200",
    ).bind(user.id, Date.now() - TRASH_TTL_MS).all();
    const items = hydrateRows(results, env, url.origin).map((item, i) => ({
      ...item, daysLeft: Math.max(1, Math.ceil((results[i].deleted_at + TRASH_TTL_MS - Date.now()) / DAY_MS)),
    }));
    return json({ items });
  }

  if (decision.route === "trash_empty") {
    // Backdating hides the items at once; the purge itself can take longer than this request
    await env.DB.prepare("UPDATE reactions SET deleted_at = 0 WHERE user_id = ? AND deleted_at IS NOT NULL").bind(user.id).run();
    ctx.waitUntil(purgeTrash(env, 0));
    return json({ ok: true });
  }

  if (decision.route === "reactions_check_hashes") {
    const body = await readJson(request);
    const hashes = Array.from(new Set(Array.isArray(body.hashes) ? body.hashes : [])).slice(0, 100).filter(Boolean);
    if (!hashes.length) return json([]);
    const res = await env.DB.prepare(`SELECT id, content_hash FROM reactions WHERE user_id = ? AND deleted_at IS NULL AND content_hash IN (${hashes.map(() => "?").join(",")})`).bind(user.id, ...hashes).all();
    return json((res.results || []).map((r) => ({ contentHash: r.content_hash, reactionId: r.id })));
  }

  if (decision.route === "reactions_upload") {
    const form = await request.formData();
    const file = form.get("file");
    const thumb = form.get("thumbnail");
    if (typeof file?.arrayBuffer !== "function") throw new UserError("missing_file", "Missing file");
    return json(await saveMediaToVault(env, ctx, {
      userId: user.id,
      bytes: new Uint8Array(await file.arrayBuffer()),
      thumbBytes: typeof thumb?.arrayBuffer === "function" ? new Uint8Array(await thumb.arrayBuffer()) : null,
      fileName: file.name || "",
      userNotes: String(form.get("userNotes") || ""),
      sfw: form.get("sfw") !== "false",
    }));
  }

  if (decision.route === "reactions_reindex_missing") {
    const res = await env.DB.prepare(
      `UPDATE reactions SET ${QUEUED}, index_job = IIF(ai_edited, 'embed', 'full') WHERE user_id = ? AND deleted_at IS NULL AND status IN ('failed', 'skipped')`,
    ).bind(user.id).run();
    enrich("queue.added_count", res.meta.changes);
    // Start a few now; the cron sweep finishes large batches
    ctx.waitUntil(sweepIndexQueue(env, { userId: user.id, limit: 8 }));
    return json({ scheduled: res.meta.changes });
  }

  if (decision.route === "reaction_restore") {
    const res = await env.DB.prepare("UPDATE reactions SET deleted_at = NULL WHERE id = ? AND user_id = ? AND deleted_at > ?")
      .bind(decision.param, user.id, Date.now() - TRASH_TTL_MS).run();
    if (!res.meta.changes) throw new UserError("reaction_not_found", "Reaction not found", 404);
    enrich("reaction.id", decision.param);
    return json({ ok: true });
  }

  if (["reaction_used", "reaction_reindex", "reaction_patch", "reaction_delete"].includes(decision.route)) {
    const id = decision.param;
    const doc = await env.DB.prepare("SELECT * FROM reactions WHERE id = ? AND user_id = ? AND deleted_at IS NULL").bind(id, user.id).first();
    if (!doc) throw new UserError("reaction_not_found", "Reaction not found", 404);
    enrich("reaction.id", id);

    if (decision.route === "reaction_used") {
      await env.DB.prepare("UPDATE reactions SET use_count = use_count + 1, last_used_at = ? WHERE id = ?").bind(Date.now(), id).run();
      return json({ ok: true });
    }
    if (decision.route === "reaction_reindex") {
      // Asking for this one item to be read again also drops any hand edits to its AI text
      await env.DB.prepare(`UPDATE reactions SET ${QUEUED}, index_job = 'full', ai_edited = 0 WHERE id = ?`).bind(id).run();
      ctx.waitUntil(indexReaction(env, id));
      return json({ ok: true });
    }
    if (decision.route === "reaction_patch") {
      const body = await readJson(request);
      const edit = (key, column) => (body[key] === undefined ? doc[column] : String(body[key]).trim().slice(0, 2000) || null);
      const next = {
        user_notes: edit("userNotes", "user_notes"), ai_caption: edit("aiCaption", "ai_caption"),
        ai_vibes: edit("aiVibes", "ai_vibes"), ai_ocr_text: edit("aiOcrText", "ai_ocr_text"),
      };
      const changed = Object.keys(next).filter((k) => (next[k] || "") !== (doc[k] || ""));
      enrich("edit.text_fields", changed.sort().join(","));
      enrich("edit.favorite", body.favorite !== undefined);
      enrich("edit.work_safe", body.sfw !== undefined);
      const aiEdited = doc.ai_edited || changed.some((k) => k !== "user_notes") ? 1 : 0;
      const searchText = changed.length
        ? bloodCall(OP_BUILD_SEARCH_TEXT, {
            aiCaption: next.ai_caption || "", aiVibes: next.ai_vibes || "", aiOcrText: next.ai_ocr_text || "",
            userNotes: next.user_notes || "", sourceText: doc.source_text || "", sourceAuthor: doc.source_author || "",
            fileName: doc.file_name || "", fallbackMediaType: doc.media_type,
          }).searchText || doc.media_type
        : doc.search_text;
      const sfwChoice = body.sfw !== undefined ? (body.sfw ? 1 : 0) : null;
      await env.DB.prepare(
        `UPDATE reactions SET user_notes = ?1, sfw = COALESCE(?2, sfw), sfw_override = COALESCE(?2, sfw_override), favorite = COALESCE(?3, favorite),
           search_text = ?4, ai_caption = ?5, ai_vibes = ?6, ai_ocr_text = ?7, ai_edited = ?8 WHERE id = ?9`,
      ).bind(
        next.user_notes, sfwChoice, body.favorite !== undefined ? (body.favorite ? 1 : 0) : null,
        searchText, next.ai_caption, next.ai_vibes, next.ai_ocr_text, aiEdited, id,
      ).run();
      if (changed.length) {
        await env.DB.prepare(`UPDATE reactions SET ${QUEUED}, index_job = 'embed' WHERE id = ?`).bind(id).run();
        ctx.waitUntil(indexReaction(env, id));
      }
      return json({ ok: true });
    }
    await env.DB.prepare("UPDATE reactions SET deleted_at = ? WHERE id = ?").bind(Date.now(), id).run();
    return json({ ok: true });
  }

  if (decision.route === "search") {
    const body = await readJson(request);
    const query = String(body.query || "").trim().slice(0, 500);
    enrich("search.query_length", query.length);
    if (!query) return json({ results: [], mode: "empty" });
    const { ids, mode } = await rankReactions(env, user.id, query, Math.min(Number(body.limit) || 64, 80));
    const { results } = await env.DB.prepare(
      "SELECT * FROM reactions WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))",
    ).bind(user.id, JSON.stringify(ids)).all();
    enrich("search.mode", mode);
    enrich("search.result_count", results.length);
    const byId = new Map(results.map((r) => [r.id, r]));
    return json({ results: hydrateRows(ids.map((id) => byId.get(id)).filter(Boolean), env, url.origin), mode });
  }

  if (decision.route === "import_x_preview") {
    const rawUrl = String((await readJson(request)).url || "").trim();
    const { isX, extracted } = await resolveTweetMedia(rawUrl);
    if (!isX) return json({ ok: true, isX: false, author: null, text: "", canonicalUrl: rawUrl, selectedIndex: null, media: [] });
    return json({
      ok: true,
      isX: true,
      author: extracted.author || null,
      text: extracted.text || "",
      canonicalUrl: extracted.canonicalUrl || rawUrl,
      selectedIndex: extracted.selectedIndex ?? null,
      media: extracted.media.map((m, index) => ({
        index,
        url: m.url,
        thumbnailUrl: m.thumbnailUrl || m.url,
        mediaType: m.mediaType || "image",
        fromQuote: Boolean(m.fromQuote),
      })),
    });
  }

  if (decision.route === "import_x") {
    const body = await readJson(request);
    return json(await runUrlImport(env, ctx, {
      userId: user.id,
      rawUrl: String(body.url || "").trim(),
      userNotes: String(body.userNotes || ""),
      sfw: body.sfw !== false,
      selectedIndices: Array.isArray(body.selectedIndices) ? body.selectedIndices.map(Number) : null,
    }));
  }

  if (decision.route === "settings_get") {
    const sRow = await env.DB.prepare("SELECT * FROM user_settings WHERE user_id = ?").bind(user.id).first();
    const counts = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(status IN ('failed', 'skipped')) AS unindexed FROM reactions WHERE user_id = ? AND deleted_at IS NULL").bind(user.id).first();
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

  throw new UserError("route_not_found", "Not found", 404);
}
