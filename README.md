# Reaction Vault

A fast personal & team library for reaction images, GIFs, and short videos—written in **[Blood](https://blood-lang.org/) (`v0.0.26`) compiled to WebAssembly** and hosted entirely on **Cloudflare Workers + D1 (SQLite) + R2**.

## Features

- **Images, animated GIFs, and short videos** — static thumbnails in the contact sheet that animate on hover or in detail view
- **Fast local media caching** — viewed reactions stay cached on-device (`CacheStorage`) for instant reloads and one-click PNG copy, Web Share, or download
- **AI tagging for images, GIFs, and videos**: videos are tagged from a still frame
- **Editable AI text**: correct a caption, its vibes or the text in the image, and search uses your version
- **30-day trash** with restore in Settings
- **Automatic SHA-256 duplicate detection** across uploads, X imports, and iPhone Shortcuts
- **Hybrid semantic + keyword search** — 768-dim embeddings in Cloudflare D1 ranked via cosine similarity + Reciprocal Rank Fusion (RRF) inside Blood WASM (`worker/server.wasm`)
- **Link importer**: paste any `x.com/.../status/...` link (or press `Ctrl+V` / `⌘V` anywhere) to import photos, GIFs, and videos with post context. Tenor, GIPHY and other pages that share an image work too
- **iPhone Share Sheet integration** — save directly from X or Photos via `POST /ingest`
- **Work Mode (SFW filter) & Light / Auto / Dark themes** — Blood & Switchblade visual system with grease-pencil favorite markers
- **Google sign-in only** (verified emails; any Google account can sign up), backed by `HttpOnly` D1 sessions

## Architecture

| Layer | Technology |
| --- | --- |
| **Frontend** | Blood (`app/` → `prebuilt/vault.wasm`) on [`blood-web`](https://github.com/anomalyco/blood-web), Blood/Switchblade CSS (`web/styles.css`), PWA |
| **Edge Backend** | Blood (`server/` → `worker/server.wasm`) running inside Cloudflare Workers (`worker/index.js`) |
| **Shared Blood packages** | `lib/media` (media domain), `lib/router` (URLs) |
| **Database & Vectors** | Cloudflare D1 (SQLite, `WEUR`) storing users, sessions, reactions, and 768-dim float32 embedding BLOBs |
| **Media Storage** | Cloudflare R2 (`reaction-vault-media`, `WEUR`, native Worker binding, $0 egress) |
| **Image conversion** | Cloudflare Images binding: stills for GIFs |
| **AI Indexing** | Claude Haiku (through Vercel AI Gateway) captions images; Gemini captions videos, backs up Claude and makes the search vectors. Runs from a retrying queue in D1 |
| **Backups** | Daily D1 dump and media copies in a second R2 bucket ([docs/operations.md](docs/operations.md)) |
| **Tracing** | Cloudflare Workers Traces, one event per request, job and item ([docs/observability.md](docs/observability.md)) |

## Development & Deploy

```sh
npm run check && npm test
npm run build       # compiles vault.wasm + server.wasm and assembles dist/
npm run dev         # local Cloudflare Workers + D1 + R2 dev server
npm run db:migrate  # apply D1 schema migrations remotely
npm run export      # download everything to export/<date>/
npm run deploy      # build + deploy to Cloudflare Workers
```

### Worker Secrets

Set via `npx wrangler secret put <NAME>`:
- `AI_GATEWAY_API_KEY` — image captions; `GOOGLE_GENERATIVE_AI_API_KEY` — video captions, backup captions and embeddings
- `AUTH_GOOGLE_ID` & `AUTH_GOOGLE_SECRET` — Google OAuth (add `https://<your-domain>/api/auth/google/callback` as an Authorized Redirect URI in Google Cloud Console)
