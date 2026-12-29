# Reaction Vault

A fast personal & team library for reaction images, GIFs, and short videos—written in **[Blood](https://blood-lang.org/) (`v0.0.26`) compiled to WebAssembly** and hosted entirely on **Cloudflare Workers + D1 (SQLite) + R2**.

## Features

- **Images, animated GIFs, and short videos** — static thumbnails in the contact sheet that animate on hover or in detail view
- **Fast local media caching** — viewed reactions stay cached on-device (`CacheStorage`) for instant reloads and one-click PNG copy, Web Share, or download
- **Automatic SHA-256 duplicate detection** across uploads, X imports, and iPhone Shortcuts
- **Hybrid semantic + keyword search** — 768-dim embeddings in Cloudflare D1 ranked via cosine similarity + Reciprocal Rank Fusion (RRF) inside Blood WASM (`worker/server.wasm`)
- **X (Twitter) link importer** — paste any `x.com/.../status/...` link (or press `Ctrl+V` / `⌘V` anywhere) to import photos, GIFs, and videos with post context
- **iPhone Share Sheet integration** — save directly from X or Photos via `POST /ingest`
- **Work Mode (SFW filter) & Light / Auto / Dark themes** — Blood & Switchblade visual system with grease-pencil favorite markers
- **Open Email/Password & Google OAuth sign-in** backed by `HttpOnly` D1 sessions (no single-owner lock unless `ALLOWED_EMAIL` is explicitly set)

## Architecture

| Layer | Technology |
| --- | --- |
| **Frontend** | Blood (`app/` → `prebuilt/vault.wasm`), custom `BVO1` binary DOM morpher (`lib/dom`), Blood/Switchblade CSS (`web/styles.css`), PWA |
| **Edge Backend** | Blood (`server/` → `worker/server.wasm`) running inside Cloudflare Workers (`worker/index.js`) |
| **Custom SDKs (`lib/`)** | `lib/dom`, `lib/media`, `lib/router`, `lib/api`, `lib/otel` |
| **Database & Vectors** | Cloudflare D1 (SQLite, `WEUR`) storing users, sessions, reactions, and 768-dim float32 embedding BLOBs |
| **Media Storage** | Cloudflare R2 (`reaction-vault-media`, `WEUR`, native Worker binding, $0 egress) |
| **AI Indexing** | Direct REST calls to Google Gemini / Vercel AI Gateway via `ctx.waitUntil` |

## Development & Deploy

```sh
blood check && blood lint && blood test
npm run build       # compiles vault.wasm + server.wasm and assembles dist/
npm run dev         # local Cloudflare Workers + D1 + R2 dev server
npm run db:migrate  # apply D1 schema migrations remotely
npm run deploy      # build + deploy to Cloudflare Workers
```

### Worker Secrets

Set via `npx wrangler secret put <NAME>`:
- `GOOGLE_GENERATIVE_AI_API_KEY` and/or `AI_GATEWAY_API_KEY` — AI vision tagging & embeddings
- `AUTH_GOOGLE_ID` & `AUTH_GOOGLE_SECRET` — Google OAuth (add `https://<your-domain>/api/auth/google/callback` as an Authorized Redirect URI in Google Cloud Console)
- `OTEL_EXPORTER_OTLP_ENDPOINT` & `OTEL_EXPORTER_OTLP_HEADERS` — optional OTLP trace proxy
- `ALLOWED_EMAIL` — optional single-owner lock (omit to keep sign-ups open)
