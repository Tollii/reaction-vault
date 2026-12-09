# Reaction Vault

A fast, personal library for reaction images, GIFs, and short videos with AI semantic search, one-click copy/share, Work mode filtering, and X (Twitter) media importing.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/preview-light.png" />
  <img alt="Reaction Vault contact sheet" src="./docs/preview-light.png" />
</picture>

## Features

- **Images, animated GIFs, and short videos** with compact 360 px static first-frame thumbnails for GIFs (plays smoothly on hover/focus and in the detail view)
- **Cloudflare R2 media storage ($0 egress)** with direct browser presigned `PUT` uploads, immutable 1-year `Cache-Control`, user-scoped object keys, and automatic fallback to Convex File Storage when R2 env vars are unset
- **Client-side media caching (`Cache API`) & incremental grid rendering** — keyed by immutable storage keys so reloads, filters, and Copy/Share/Download serve from local device cache with ref-counted object URLs, bounded LRU memory, and automatic cache wipe on sign-out
- **SHA-256 duplicate detection** across browser uploads, X link imports, and `/ingest` so identical files are skipped before upload or AI indexing
- **Semantic + keyword hybrid search** using Reciprocal Rank Fusion over a dedicated `reactionEmbeddings` 768-dim vector table and Convex full-text search, powered by **Vercel AI SDK** (Gemini vision + `gemini-embedding-001`, routed through **Vercel AI Gateway** or direct Google API)
- **Descriptive auto-naming** (`slug-xxxxx.ext`) generated during AI indexing and viewable/copyable in reaction details
- **Native X (Twitter) link importer** — paste any `x.com/.../status/...` link (or press `Ctrl+V` anywhere) to import all photos, GIFs, and videos with post context
- **iPhone Share Sheet integration** via an authenticated Convex HTTP Action (`/ingest`) + Apple Shortcut
- **Work Mode (SFW filter)** with instant client-side filtering and **Light / Auto / Dark** theme persisted per device
- **Convex Auth** with Google OAuth and email/password sign-in (plus optional `ALLOWED_EMAIL` owner lock)
- **End-to-end OpenTelemetry tracing & canonical wide events** across the browser SPA (`/api/otel` proxy), Convex Node actions, and Convex HTTP routes (vendor-neutral OTLP; see [`docs/observability.md`](./docs/observability.md))

---

## Architecture

| Layer | Technology |
| --- | --- |
| **Frontend** | React 19, TanStack Router, Vite 6, Tailwind CSS v4, PWA |
| **Backend & DB** | Convex (realtime queries/mutations, vector + text search, scheduled actions, Convex Auth) |
| **Media Storage** | Cloudflare R2 (`@aws-sdk/client-s3` + presigned `PUT` URLs), fallback to Convex File Storage |
| **AI Indexing & Search** | Vercel AI SDK (`ai`, `@ai-sdk/google`), Vercel AI Gateway (BYOK + credit fallback) |
| **Observability** | OpenTelemetry OTLP/HTTP (`reaction-vault-web` + `reaction-vault-convex`), tail-sampled wide events |
| **Code Quality & CI** | `oxlint` (128 rules including `anti-slop` + custom `type-design` guards), observability lint, TypeScript strict, Vitest, GitHub Actions |

---

## 1. Local Setup & Connect Convex

```bash
npm install
npx convex dev
```

When prompted by `npx convex dev`, sign into your Convex account and link or create a project (e.g. `reaction-vault`). This creates `.env.local` with `VITE_CONVEX_URL` and syncs your schema and functions.

Initialize **Convex Auth** keys in a second terminal:

```bash
npx @convex-dev/auth
```

### Optional: Google OAuth & Owner Lock

To enable **Sign in with Google**, create a Web OAuth client in Google Cloud Console with redirect URI `https://<your-deployment>.convex.site/api/auth/callback/google`, then set:

```bash
npx convex env set AUTH_GOOGLE_ID "your-google-client-id"
npx convex env set AUTH_GOOGLE_SECRET "your-google-client-secret"
npx convex env set SITE_URL "http://localhost:5173"
```

To restrict sign-ups to a single account:

```bash
npx convex env set ALLOWED_EMAIL "you@example.com"
```

---

## 2. Configure AI Semantic Search

Pick **Vercel AI Gateway** (recommended for usage/spend tracking and easy model switching) **or** a direct Google Gemini API key:

### Option A: Vercel AI Gateway (with optional Gemini BYOK)
```bash
npx convex env set AI_GATEWAY_API_KEY "your-gateway-key"
# Optional: also set GOOGLE_GENERATIVE_AI_API_KEY to use BYOK with automatic Gateway credit fallback
# Optional model overrides:
# npx convex env set AI_VISION_MODEL "google/gemini-3.5-flash-lite"
# npx convex env set AI_EMBEDDING_MODEL "google/gemini-embedding-001"
```

### Option B: Direct Google Gemini API Key
Get a key from [Google AI Studio](https://aistudio.google.com/apikey):

```bash
npx convex env set GOOGLE_GENERATIVE_AI_API_KEY "your-key-here"
```

---

## 3. Configure Cloudflare R2 Storage (Optional, Recommended)

Without R2 env vars, uploads fall back to Convex File Storage. To serve media from Cloudflare R2 ($0 egress):

1. Create an R2 bucket (e.g. `reaction-vault-media`), enable its public `r2.dev` URL or custom domain, and configure CORS allowing `GET`, `PUT`, `HEAD` with `Content-Type` and `Cache-Control` headers.
2. Create an R2 API Token with **Object Read & Write** scoped to the bucket.
3. Set the env vars in Convex:

```bash
npx convex env set R2_ACCOUNT_ID "your-cloudflare-account-id"
npx convex env set R2_BUCKET_NAME "reaction-vault-media"
npx convex env set R2_PUBLIC_URL "https://pub-xxxx.r2.dev"
npx convex env set R2_KEY_PREFIX "dev"
npx convex env set R2_ACCESS_KEY_ID "your-r2-access-key-id"
npx convex env set R2_SECRET_ACCESS_KEY "your-r2-secret-access-key"
```

---

## 4. Configure Observability (Optional)

Tracing uses standard OTLP/HTTP and works with Honeycomb, Grafana Tempo, Datadog, or any OTLP collector. See [`docs/observability.md`](./docs/observability.md) for full details and tail-sampling configuration.

```bash
# Convex backend traces
npx convex env set OTEL_EXPORTER_OTLP_ENDPOINT "https://api.eu1.honeycomb.io"
npx convex env set OTEL_EXPORTER_OTLP_HEADERS "x-honeycomb-team=your-ingest-key"
```

Set the same `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` env vars in Vercel to activate the `/api/otel` browser trace proxy.

---

## 5. Run & Verify Locally

```bash
npm run dev         # Vite frontend (http://localhost:5173)
npm run lint        # oxlint (anti-slop + type-design) + observability AST lint
npm run typecheck   # tsc --noEmit on app + convex
npm test            # Vitest unit & telemetry test suite
npm run build       # Production Vite bundle
```

---

## 6. Deploy to Vercel + Convex (Prod & PR Previews)

This repository is wired for automatic production and PR preview deployments via `scripts/vercel-build.mjs` and `scripts/vercel-ignore-build.mjs` (documentation-only changes skip redeploys):

1. In **Convex**, create a production deployment, copy your production env vars with `--prod` (set `R2_KEY_PREFIX="prod"` and `SITE_URL="https://<your-vercel-domain>"`), and generate a Production Deploy Key and Preview Deploy Key.
2. In **Vercel**, import the GitHub repository:
   - **Build Command:** `npm run build:vercel`
   - **Environment Variables:**
     - `CONVEX_DEPLOY_KEY` (Production key for Production, Preview key for Preview)
     - `VITE_CONVEX_URL` (Production Convex URL for Production; preview deployments inject their own dynamically)
     - `OTEL_EXPORTER_OTLP_ENDPOINT` & `OTEL_EXPORTER_OTLP_HEADERS` (optional, for `/api/otel`)
3. Push to `main` to deploy production, or open a PR for an isolated Vercel + Convex preview environment.

---

## 7. iPhone Setup

1. Open your deployed Vercel URL in Safari on iPhone → **Share → Add to Home Screen** (installs as a full-screen PWA and preserves local `CacheStorage` past iOS Safari's 7-day eviction window).
2. Open **Settings** inside the app to generate your personal Shortcut token and follow the Apple Shortcut steps to save directly from the X app's Share Sheet.
