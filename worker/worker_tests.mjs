// Runs the real Worker and server.wasm against in-memory SQLite (D1), Maps (R2) and a scripted fetch.
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "cloudflare:workers") return next(specifier, context);
    return { url: new URL("./test_tracing.mjs", import.meta.url).href, shortCircuit: true };
  },
  load(url, context, next) {
    if (!url.endsWith("/server.wasm")) return next(url, context);
    const source = `import fs from "node:fs"; export default new WebAssembly.Module(fs.readFileSync(new URL(${JSON.stringify(url)})));`;
    return { format: "module", source, shortCircuit: true };
  },
});
const worker = (await import("./index.js")).default;
const { invoke, lastSpan, spans } = await import("./test_tracing.mjs");

const ORIGIN = "https://vault.test";
const SWEEP = { cron: "*/2 * * * *" };
const DAILY = { cron: "17 3 * * *" };
const DAY = 24 * 60 * 60 * 1000;
const migrations = fs.readdirSync(new URL("../migrations/", import.meta.url)).sort()
  .map((f) => fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8"));

const png = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`image ${tag}`)]);
const gif = (tag) => Buffer.from(`GIF89a image ${tag}`);
const heic = (tag) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftypheic photo ${tag}`)]);
const mp4 = (tag) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftypisom video ${tag}`)]);

function openDatabase() {
  const db = new DatabaseSync(":memory:");
  for (const sql of migrations) db.exec(sql);
  return db;
}

function d1(db) {
  const bindings = (args) => args.map((a) => (a === undefined ? assert.fail("D1 rejects undefined") : a));
  const prepare = (sql) => {
    const st = {
      args: [],
      bind(...args) { st.args = bindings(args); return st; },
      first: async () => db.prepare(sql).get(...st.args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...st.args) }),
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...st.args).changes) } }),
    };
    return st;
  };
  return { prepare, batch: async (statements) => { for (const s of statements) await s.run(); } };
}

function r2() {
  const store = new Map();
  return {
    store,
    async put(key, body, opts = {}) {
      const bytes = body instanceof ReadableStream ? new Uint8Array(await new Response(body).arrayBuffer()) : Buffer.from(body);
      store.set(key, { bytes, httpMetadata: opts.httpMetadata });
    },
    async get(key, { range: headers } = {}) {
      const o = store.get(key);
      if (!o) return null;
      const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(headers?.get("range") || "") || [];
      const offset = Number(from || 0);
      const end = to ? Math.min(Number(to) + 1, o.bytes.byteLength) : o.bytes.byteLength;
      if (offset >= end) throw new Error("get: The requested range is not satisfiable (10039)");
      return {
        size: o.bytes.byteLength,
        ...(headers && { range: { offset, length: end - offset } }),
        body: new Response(o.bytes.subarray(offset, end)).body,
        httpMetadata: o.httpMetadata,
        arrayBuffer: async () => new Uint8Array(o.bytes).buffer,
        writeHttpMetadata: (h) => h.set("Content-Type", o.httpMetadata.contentType),
      };
    },
    async delete(keys) { for (const k of [keys].flat()) store.delete(k); },
  };
}

let db, env, cookie, pending, remote, vision, visionInputs, gateway;

beforeEach(async () => {
  spans.length = 0;
  db = openDatabase();
  env = {
    DB: d1(db), MEDIA: r2(), BACKUP: r2(), ASSETS: { fetch: async () => new Response("asset") },
    AUTH_GOOGLE_ID: "id", AUTH_GOOGLE_SECRET: "secret", GOOGLE_GENERATIVE_AI_API_KEY: "key",
  };
  pending = [];
  visionInputs = [];
  gateway = null;
  vision = async () => ({ shortSlug: "smug-cat", caption: "A smug cat", ocrText: "", vibes: "smug", sfw: true });
  remote = {};
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    assert.doesNotMatch(u, /[?&]key=/, "traces store URLs, so keys belong in headers");
    if (u.includes(":generateContent")) {
      visionInputs.push(JSON.parse(init.body).contents[0].parts[1].inline_data);
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(await vision()) }] } }] });
    }
    if (u.includes("ai-gateway.vercel.sh/v1/chat/completions") && gateway) return gateway(JSON.parse(init.body));
    if (u.includes(":embedContent")) {
      const text = JSON.parse(init.body).content.parts[0].text;
      return Response.json({ embedding: { values: Array.from({ length: 768 }, (_, i) => (i === (/dog/i.test(text) ? 1 : 0) ? 1 : 0)) } });
    }
    for (const [prefix, reply] of Object.entries(remote)) if (u.startsWith(prefix)) return reply();
    return new Response("not found", { status: 404 });
  };
  cookie = (await signIn({ email: "me@example.com", email_verified: true, sub: "g1" })).session;
});

const settle = async () => { while (pending.length) await pending.shift(); };
const cron = (event) => invoke(() => worker.scheduled(event, env));
const send = (path, { method = "GET", body, headers = {}, as = cookie } = {}) =>
  invoke(() => worker.fetch(new Request(ORIGIN + path, { method, body, headers: { ...(as ? { cookie: as } : {}), ...headers } }), env, { waitUntil: (p) => pending.push(p) }));
const api = async (method, path, body) => {
  const res = await send(path, { method, body: body && JSON.stringify(body) });
  return { status: res.status, ...(await res.json()) };
};
const row = (id) => db.prepare("SELECT * FROM reactions WHERE id = ?").get(id);

async function signIn(profile, { keepCookie = true } = {}) {
  remote["https://oauth2.googleapis.com/token"] = () => Response.json({ access_token: "t" });
  remote["https://openidconnect.googleapis.com/"] = () => Response.json(profile);
  const start = await send("/api/auth/google", { as: null });
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const oauth = start.headers.get("set-cookie").split(";")[0];
  const done = await send(`/api/auth/google/callback?code=c&state=${state}`, { as: keepCookie ? oauth : null });
  const session = done.headers.getSetCookie().find((c) => c.startsWith("rv_session="))?.split(";")[0];
  return { session, location: decodeURIComponent(done.headers.get("location")) };
}

async function upload(bytes, { name = "file.png", type = "image/png", thumb, ...fields } = {}) {
  const form = new FormData();
  form.set("file", new File([bytes], name, { type }));
  if (thumb) form.set("thumbnail", new File([thumb], "thumb"));
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const res = await send("/api/reactions/upload", { method: "POST", body: form });
  return { status: res.status, ...(await res.json()) };
}

test("sign-in needs a verified Google email and a state from the same browser", async () => {
  const unverified = await signIn({ email: "me@example.com", sub: "g2" });
  assert.equal(unverified.session, undefined);
  assert.match(unverified.location, /Verify your email/);
  assert.equal(lastSpan("GET auth_google_callback").attributes.refusal, "email_not_verified");

  const forged = await signIn({ email: "attacker@example.com", email_verified: true, sub: "g3" }, { keepCookie: false });
  assert.equal(forged.session, undefined);
  assert.match(forged.location, /expired/);
  assert.equal(lastSpan("GET auth_google_callback").attributes.refusal, "sign_in_state_mismatch");

  remote["https://oauth2.googleapis.com/token"] = () => new Response("", { status: 500 });
  const start = await send("/api/auth/google", { as: null });
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  await send(`/api/auth/google/callback?code=c&state=${state}`, { as: start.headers.get("set-cookie").split(";")[0] });
  assert.equal(lastSpan("GET auth_google_callback").attributes["error.type"], "google_token_failed");
});

test("uploads are identified by content, so HTML can never be stored or served", async () => {
  const html = await upload(Buffer.from("<html><script>alert(1)</script></html>"), { name: "cat.png", type: "image/png" });
  assert.equal(html.status, 415);
  assert.equal(env.MEDIA.store.size, 0);

  const { id } = await upload(png("a"), { type: "text/html", mimeType: "text/html" });
  const res = await send(`/media/${row(id).r2_key}`, { as: null });
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-security-policy"), /sandbox/);
});

test("media answers range and HEAD requests, which video players and link previews need", async () => {
  const bytes = mp4("a");
  const { id } = await upload(bytes, { name: "clip.mp4" });
  const path = `/media/${row(id).r2_key}`;

  const part = await send(path, { as: null, headers: { range: "bytes=4-7" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 4-7/${bytes.length}`);
  assert.equal(await part.text(), "ftyp");
  assert.equal((await send(path, { as: null, headers: { range: "bytes=9999-" } })).status, 416);

  const head = await send(path, { as: null, method: "HEAD" });
  assert.equal(head.headers.get("content-type"), "video/mp4");
  assert.equal(head.headers.get("content-length"), String(bytes.length));
});

test("AI never overwrites a work-safe choice, even one made while indexing runs", async () => {
  const marked = await upload(png("a"), { sfw: "false" });
  await settle();
  assert.equal(row(marked.id).status, "ready", row(marked.id).error_message);
  assert.equal(row(marked.id).sfw, 0);

  let release;
  vision = () => new Promise((resolve) => { release = () => resolve({ caption: "fine", sfw: true }); });
  const { id } = await upload(png("b"));
  for (let i = 0; i < 1000 && !release; i++) await new Promise((r) => setTimeout(r, 1));
  await api("PATCH", `/api/reactions/${id}`, { sfw: false });
  release();
  await settle();
  assert.equal(row(id).ai_caption, "fine");
  assert.equal(row(id).sfw, 0);
});

test("items count as reviewed for Work Mode only after AI or the user has judged them", async () => {
  vision = async () => { throw new Error("provider down"); };
  const { id } = await upload(png("a"));
  await settle();
  const reviewed = async () => (await api("GET", "/api/reactions")).items.find((r) => r._id === id).sfwReviewed;
  assert.equal(row(id).status, "failed");
  assert.equal(await reviewed(), false);
  await api("PATCH", `/api/reactions/${id}`, { sfw: true });
  assert.equal(await reviewed(), true);
});

test("videos are tagged from their still, or from the clip itself when there is none", async () => {
  const still = await upload(mp4("a"), { name: "a.mp4", type: "video/mp4", thumb: png("still") });
  await settle();
  const bare = await upload(mp4("b"), { name: "b.mp4", type: "video/mp4" });
  await settle();
  assert.deepEqual(visionInputs.map((i) => i.mime_type), ["image/png", "video/mp4"]);
  for (const { id } of [still, bare]) {
    assert.equal(row(id).ai_caption, "A smug cat");
    assert.match(row(id).file_name, /^smug-cat-\w{5}\.mp4$/);
  }
});

test("Claude captions images, Gemini takes videos and steps in when Claude can't answer", async () => {
  env.AI_GATEWAY_API_KEY = "gateway key";
  let model;
  gateway = async (body) => {
    model = body.model;
    const content = JSON.stringify({ shortSlug: "sly-fox", caption: "A sly fox", ocrText: "", vibes: "sly", sfw: true });
    const routing = { modelAttempts: [{ providerAttempts: [{ credentialType: "byok", success: true }] }] };
    return Response.json({ choices: [{ message: { content: `Here it is:\n${content}`, provider_metadata: { gateway: { routing } } } }] });
  };
  const image = await upload(png("a"));
  await settle();
  assert.equal(row(image.id).ai_caption, "A sly fox");
  assert.match(model, /^anthropic\//);
  const { attributes } = lastSpan("index_reaction");
  assert.deepEqual([attributes["ai.vision_provider"], attributes["ai.gateway_credential"]], ["ai_gateway", "byok"]);

  const video = await upload(mp4("b"), { name: "b.mp4" });
  await settle();
  assert.equal(row(video.id).ai_caption, "A smug cat");

  gateway = async () => new Response("", { status: 402 });
  const backup = await upload(png("c"));
  await settle();
  assert.equal(row(backup.id).ai_caption, "A smug cat");
  assert.equal(lastSpan("index_reaction").attributes["ai.vision_provider"], "gemini");
});

test("new files keep a readable name and the right extension before AI runs", async () => {
  vision = () => new Promise(() => {});
  for (let i = 0; i < 8; i++) {
    const { id } = await upload(mp4(`n${i}`), { name: "Happy Dance.mp4" });
    assert.match(row(id).file_name, /^happy-dance-\w{5}\.mp4$/);
  }
});

test("interrupted indexing is retried by the sweep and gives up after three attempts", async () => {
  const { id } = await upload(png("a"));
  await settle();
  const interrupt = (attempts) => db.prepare("UPDATE reactions SET status = 'indexing', index_started_at = ?, index_attempts = ? WHERE id = ?").run(Date.now() - 6 * 60_000, attempts, id);

  interrupt(1);
  await cron(SWEEP);
  assert.equal(row(id).status, "ready");

  interrupt(3);
  await cron(SWEEP);
  assert.equal(row(id).status, "failed");
  assert.equal(lastSpan("index_reaction").attributes["error.type"], "index_interrupted");
  assert.equal(lastSpan("sweep_index_queue").attributes["queue.due_count"], 1);

  assert.equal((await api("POST", "/api/reactions/reindex-missing", {})).scheduled, 1);
  await settle();
  assert.equal(row(id).status, "ready");
});

test("trash hides, restores and purges reactions with their media", async () => {
  const { id } = await upload(png("a"));
  const other = await upload(png("b"));
  await settle();
  await api("DELETE", `/api/reactions/${id}`);
  assert.deepEqual((await api("GET", "/api/reactions")).items.map((r) => r._id), [other.id]);
  assert.deepEqual((await api("GET", "/api/trash")).items.map((r) => r._id), [id]);
  assert.ok(!(await api("POST", "/api/search", { query: "smug" })).results.some((r) => r._id === id));

  assert.equal((await api("POST", `/api/reactions/${id}/restore`, {})).status, 200);
  assert.equal((await api("GET", "/api/reactions")).items.length, 2);

  await api("DELETE", `/api/reactions/${id}`);
  assert.equal((await upload(png("a"))).id, id, "uploading a trashed file brings it back");

  await api("DELETE", `/api/reactions/${id}`);
  const key = row(id).r2_key;
  await cron(DAILY);
  assert.ok(env.MEDIA.store.has(key), "kept for 30 days");
  db.prepare("UPDATE reactions SET deleted_at = ? WHERE id = ?").run(Date.now() - 31 * DAY, id);
  await cron(DAILY);
  assert.equal(row(id), undefined);
  assert.ok(!env.MEDIA.store.has(key));
  assert.equal(lastSpan("purge_trash").attributes["purge.reaction_count"], 1);

  await api("DELETE", `/api/reactions/${other.id}`);
  await api("DELETE", "/api/trash");
  await settle();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reactions").get().n, 0);
  assert.equal(env.MEDIA.store.size, 0);
});

test("a backup restores into an empty database, and drops purged media after 30 days", async () => {
  const { id } = await upload(png("a"));
  await api("PATCH", `/api/reactions/${id}`, { userNotes: "it's\na 'quoted' note" });
  await settle();
  await cron(SWEEP);
  await cron(DAILY);
  const key = row(id).r2_key;
  assert.ok(env.BACKUP.store.has(key));

  const restored = openDatabase();
  restored.exec(Buffer.from([...env.BACKUP.store].find(([k]) => k.startsWith("db/"))[1].bytes).toString());
  const copy = restored.prepare("SELECT * FROM reactions WHERE id = ?").get(id);
  assert.equal(copy.user_notes, "it's\na 'quoted' note");
  assert.deepEqual([copy.status, copy.index_job], ["indexing", "embed"]);
  assert.equal(restored.prepare("SELECT COUNT(*) AS n FROM users").get().n, 1);

  await api("DELETE", `/api/reactions/${id}`);
  await api("DELETE", "/api/trash");
  await settle();
  assert.ok(env.BACKUP.store.has(key));
  db.prepare("UPDATE purged_media SET purged_at = ?").run(Date.now() - 31 * DAY);
  await cron(DAILY);
  assert.ok(!env.BACKUP.store.has(key));
});

test("search combines meaning and keywords, and survives an AI outage", async () => {
  const cat = await upload(png("a"));
  await settle();
  vision = async () => ({ shortSlug: "happy-dog", caption: "A happy dog", vibes: "joy", sfw: true });
  const dog = await upload(png("b"));
  await settle();
  const semantic = await api("POST", "/api/search", { query: "dog energy" });
  assert.equal(semantic.mode, "hybrid");
  assert.deepEqual(semantic.results.map((r) => r._id), [dog.id]);

  const online = globalThis.fetch;
  globalThis.fetch = async (u, i) => (String(u).includes(":embedContent") ? new Response("", { status: 503 }) : online(u, i));
  const keyword = await api("POST", "/api/search", { query: "smug" });
  assert.equal(keyword.mode, "keyword");
  const event = lastSpan("POST search").attributes;
  assert.deepEqual([event["search.mode"], event["search.embedding_failure"], event.outcome], ["keyword", "embedding_failed", "success"]);
  assert.ok(!JSON.stringify(event).includes("smug"), "search text is private");
  assert.deepEqual(keyword.results.map((r) => r._id), [cat.id]);
});

test("ingest saves a linked photo only, plus raw files, and rejects bad tokens", async () => {
  const { ingestToken } = await api("POST", "/api/settings/token", {});
  const ingest = async (body, headers = {}) => {
    const res = await send("/ingest", { method: "POST", as: null, body, headers: { authorization: `Bearer ${ingestToken}`, ...headers } });
    return { status: res.status, ...(await res.json()) };
  };
  const photos = [1, 2, 3].map((n) => ({ url: `https://pbs.twimg.com/${n}.png` }));
  remote["https://api.fxtwitter.com/"] = () => Response.json({ tweet: { text: "three", author: { screen_name: "alice" }, media: { photos } } });
  remote["https://pbs.twimg.com/"] = () => new Response(png(Math.random()));

  assert.equal((await ingest("https://x.com/alice/status/1/photo/2", { "content-type": "text/plain" })).importedCount, 1);
  assert.equal((await ingest(JSON.stringify({ url: "https://x.com/alice/status/1" }), { "content-type": "application/json" })).importedCount, 3);
  const event = lastSpan("POST ingest").attributes;
  assert.deepEqual([event["import.saved_count"], event["import.x_source"], event["ingest.body"]], [3, "fxtwitter", "json"]);
  assert.equal((await ingest(png("raw"), { "content-type": "application/octet-stream" })).message, "Saved 1 reaction!");
  assert.equal((await ingest("no link here", { "content-type": "text/plain" })).status, 415);
  assert.equal((await ingest(png("x"), { authorization: "Bearer nope" })).status, 401);
});

test("one account cannot reach another account's reactions", async () => {
  const { id } = await upload(png("a"));
  await settle();
  cookie = (await signIn({ email: "other@example.com", email_verified: true, sub: "g9" })).session;
  assert.equal((await api("GET", "/api/reactions")).items.length, 0);
  for (const [method, path] of [["PATCH", ""], ["DELETE", ""], ["POST", "/used"], ["POST", "/reindex"], ["POST", "/restore"]]) {
    assert.equal((await api(method, `/api/reactions/${id}${path}`, {})).status, 404, `${method} ${path}`);
  }
  assert.equal((await api("POST", "/api/search", { query: "smug" })).results.length, 0);
});

test("saving limits and rate limits answer with a clear 429", async () => {
  const user = db.prepare("SELECT id FROM users").get().id;
  const add = db.prepare("INSERT INTO reactions (id, user_id, media_type, mime_type, search_text, created_at) VALUES (?, ?, 'image', 'image/png', '', ?)");
  for (let i = 0; i < 500; i++) add.run(`r${i}`, user, Date.now());
  assert.match((await upload(png("a"))).error, /today's limit/);

  env.RATE_LIMIT = { limit: async () => ({ success: false }) };
  assert.equal((await api("POST", "/api/search", { query: "cat" })).status, 429);
  assert.equal((await api("GET", "/api/reactions")).status, 200);
});

test("GIFs get a still to tag and preview, and saving never depends on it", async () => {
  const image = {
    transform: () => image,
    output: async () => ({ response: () => new Response(Buffer.from("RIFF\0\0\0\0WEBPVP8 still")) }),
  };
  env.IMAGES = { input: () => image };
  const animated = row((await upload(gif("a"), { name: "a.gif" })).id);
  await settle();
  assert.equal(animated.mime_type, "image/gif");
  assert.match(animated.r2_thumbnail_key, /\.webp$/);
  assert.deepEqual(visionInputs.map((i) => i.mime_type), ["image/webp"]);

  env.IMAGES = { input: () => { throw new Error("quota used up"); } };
  assert.equal((await upload(gif("c"))).status, 200);
});

test("HEIC photos are refused", async () => {
  assert.equal((await upload(heic("a"), { name: "a.heic", type: "image/heic" })).status, 415);
  assert.equal(env.MEDIA.store.size, 0);
});

test("corrected AI text is searchable and survives bulk re-indexing", async () => {
  const { id } = await upload(png("a"));
  await settle();
  await api("PATCH", `/api/reactions/${id}`, { aiCaption: "A very good dog", aiVibes: "loyal" });
  await settle();
  assert.equal(row(id).status, "ready");
  assert.deepEqual((await api("POST", "/api/search", { query: "loyal" })).results.map((r) => r._id), [id]);
  assert.equal((await api("GET", "/api/reactions")).items[0].aiEdited, true);

  db.prepare("UPDATE reactions SET status = 'failed' WHERE id = ?").run(id);
  await api("POST", "/api/reactions/reindex-missing", {});
  await settle();
  assert.equal(row(id).ai_caption, "A very good dog");

  await api("POST", `/api/reactions/${id}/reindex`, {});
  await settle();
  assert.equal(row(id).ai_caption, "A smug cat", "re-indexing this one item asks for a fresh reading");
});

test("a link to a page imports the media it shares, and says so when there is none", async () => {
  const page = (html) => () => new Response(html, { headers: { "content-type": "text/html" } });
  remote["https://tenor.com/view/cat"] = page('<meta property="og:image" content="https://media.tenor.com/cat.gif"><meta property="og:video" content="https://media.tenor.com/cat.mp4">');
  remote["https://media.tenor.com/cat.gif"] = () => new Response(gif("tenor"));
  const saved = await api("POST", "/api/import/x", { url: "https://tenor.com/view/cat" });
  assert.equal(saved.importedCount, 1);
  assert.equal(row(saved.importedIds[0]).mime_type, "image/gif");
  assert.equal(row(saved.importedIds[0]).source_url, "https://tenor.com/view/cat");

  remote["https://example.com/"] = page("<p>words</p>");
  assert.match((await api("POST", "/api/import/x", { url: "https://example.com/" })).error, /No image, GIF or video/);
  assert.match((await api("POST", "/api/import/x", { url: "https://x.com/alice" })).error, /isn't a post/);
});

test("using the app keeps you signed in, and trash says how long is left", async () => {
  db.prepare("UPDATE sessions SET expires_at = ?").run(Date.now() + DAY);
  const me = await send("/api/me");
  assert.match(me.headers.get("set-cookie"), /rv_session=.+Max-Age=2592000/);
  assert.ok(db.prepare("SELECT expires_at FROM sessions").get().expires_at > Date.now() + 29 * DAY);

  const { id } = await upload(png("a"));
  await settle();
  await api("DELETE", `/api/reactions/${id}`);
  db.prepare("UPDATE reactions SET deleted_at = ? WHERE id = ?").run(Date.now() - 28.5 * DAY, id);
  assert.equal((await api("GET", "/api/trash")).items[0].daysLeft, 2);
});

test("each request and each background job is its own unit of work", async () => {
  const { id } = await upload(png("a"));
  await settle();
  const me = db.prepare("SELECT id FROM users").get().id;
  const request = lastSpan("POST reactions_upload");
  assert.deepEqual(request.attributes, { "app.route": "reactions_upload", "actor.id": me, outcome: "success" });
  assert.deepEqual(lastSpan("save_reaction").attributes, {
    "actor.id": me, "reaction.id": id, "save.outcome": "created",
    "media.mime_type": "image/png", "media.bytes": png("a").length, "media.still": "none", outcome: "success",
  });
  assert.deepEqual(lastSpan("index_reaction").attributes, {
    "actor.id": me, "reaction.id": id, "index.job": "full", "index.attempt": 1, "index.input": "file", "index.outcome": "ready",
    "ai.vision_provider": "gemini", "ai.embedding_provider": "gemini", outcome: "success",
  });

  await cron(SWEEP);
  assert.equal(lastSpan("backup_reaction").attributes["reaction.id"], id);
  assert.equal(lastSpan("backup_reaction").parent, lastSpan("backup_media"));
  assert.equal(lastSpan("invocation").attributes.outcome, "success");
});

test("failures are marked on the unit that failed, without the error's message", async () => {
  vision = async () => { throw new Error("secret detail"); };
  await upload(png("a"));
  await settle();
  const job = lastSpan("index_reaction");
  assert.deepEqual([job.attributes.outcome, job.attributes["error.type"], job.status], ["error", "Error", "error"]);
  assert.equal(job.attributes["index.outcome"], "failed");
  assert.equal(lastSpan("POST reactions_upload").attributes.outcome, "success");

  env.BACKUP.put = async () => { throw new TypeError("secret detail"); };
  await assert.rejects(cron(DAILY));
  assert.equal(lastSpan("backup_database").attributes["error.type"], "TypeError");
  assert.equal(lastSpan("purge_trash").attributes.outcome, "success", "one failed job does not stop the rest");
  assert.equal(lastSpan("invocation").attributes.outcome, "error");

  env.DB.prepare = () => { throw new Error("secret detail"); };
  assert.equal((await send("/api/reactions")).status, 500);
  assert.equal(lastSpan("GET reactions_list").attributes.outcome, "error");
  assert.match(lastSpan("GET reactions_list").exceptions[0].stack, /^Error\n\s+at /);
  assert.doesNotMatch(JSON.stringify(spans.map((s) => [s.attributes, s.exceptions])), /secret detail/);
});

test("a refusal is recorded by its code and does not count as an error", async () => {
  await upload(Buffer.from("<html></html>"));
  for (const name of ["save_reaction", "POST reactions_upload"]) {
    const { attributes, status } = lastSpan(name);
    assert.deepEqual([attributes.refusal, attributes.outcome, status], ["unsupported_file", "success", "unset"], name);
  }
  await send("/api/reactions", { as: null });
  assert.equal(lastSpan("GET reactions_list").attributes.refusal, "not_authenticated");
  await send("/ingest", { method: "POST", as: null, body: "x", headers: { authorization: "Bearer nope" } });
  assert.equal(lastSpan("POST ingest").attributes.refusal, "invalid_ingest_token");
});

test("sign-in codes and emails stay out of telemetry", async () => {
  const recorded = JSON.stringify(spans.map((s) => [s.name, s.attributes]));
  assert.equal(lastSpan("GET auth_google_callback").attributes["url.full"], `${ORIGIN}/api/auth/google/callback`);
  assert.doesNotMatch(recorded, /code=|state=|@/);
});

test("only the telemetry module logs or opens spans", () => {
  const root = new URL("../", import.meta.url);
  const sources = ["worker", "web", "lib"].flatMap((dir) => fs.readdirSync(new URL(dir, root), { recursive: true }).map((f) => `${dir}/${f}`))
    .filter((f) => f.endsWith(".js") && f !== "worker/telemetry.js");
  assert.ok(sources.includes("worker/index.js"));
  for (const f of sources) {
    assert.doesNotMatch(fs.readFileSync(new URL(f, root), "utf8"), /\bconsole\.|cloudflare:workers|\btracing\b|startSpan|startActiveSpan/, f);
  }
});

test("docs/observability.md lists exactly the fields and refusal codes the Worker records", () => {
  const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
  const source = read("./index.js") + read("./telemetry.js");
  const matches = (text, pattern) => [...new Set([...text.matchAll(pattern)].map((m) => m[1]))].sort();
  const docs = read("../docs/observability.md");
  const table = (heading) => matches(docs.split(`### ${heading}\n`)[1].split("\n#")[0].replace(/^(\| [^|]+).*$/gm, "$1"), /`([^`]+)`/g);

  assert.equal(source.match(/\benrich\((?!")/g).length, 1, "fields are named by a literal, except in enrich itself");
  assert.deepEqual(table("Schema"), [...matches(source, /(?:enrich|setAttribute)\("([^"]+)"/g)].sort());
  assert.deepEqual(table("Refusal codes"), matches(source, /(?:new UserError|refuseIngest|authRefused|enrich\("refusal",)\(? ?"([a-z_]+)"/g));
  assert.deepEqual(table("Failure codes"), matches(source, /new DependencyError\("([a-z_]+)"/g));
});
