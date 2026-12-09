# Reaction Vault

Fast, personal reaction library for **Microsoft Teams (desktop)** and **iPhone (social media)** with semantic search, instant copy/share, Work mode filtering, and native X (Twitter) media importing.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/preview-light.png" />
  <img alt="Reaction Vault contact sheet" src="./docs/preview-light.png" />
</picture>

## Features

- **Images, animated GIFs, and short videos** stored in Convex File Storage
- **Semantic + keyword hybrid search** powered by **Vercel AI SDK** (Gemini Flash vision + `gemini-embedding-001` 768-dim vectors in Convex, swappable in `convex/aiProvider.ts`)
- **Native X (Twitter) link importer** — paste any `x.com/.../status/...` link (or `Ctrl+V` anywhere!) to pull all photos, GIFs, and videos plus tweet context
- **iPhone Share Sheet integration** via an authenticated Convex HTTP Action (`/ingest`) + 30-second Apple Shortcut
- **Work Mode (SFW filter)** and **Light / Auto / Dark** theme persisted per device
- **Convex Auth** (email + password, with optional `ALLOWED_EMAIL` owner lock)
- **TanStack Router + Vite + Tailwind CSS v4** PWA, ready for Vercel

---

## 1. Local Setup & Connect Convex

```bash
npm install
npx convex dev
```

When prompted by `npx convex dev`, sign into your Convex account and create a new project (e.g. `reaction-vault`). This creates `.env.local` with `VITE_CONVEX_URL` and syncs your schema + functions.

In a second terminal, initialize **Convex Auth** keys:

```bash
npx @convex-dev/auth
```

---

## 2. Configure AI Semantic Search (Vercel AI SDK)

Pick **either** a Google Gemini API key directly **or** Vercel AI Gateway (makes swapping between Gemini, OpenAI, Anthropic, etc. a single env var change):

### Option A: Google Gemini API Key (default)
Get a free/pay-as-you-go key from [Google AI Studio](https://aistudio.google.com/apikey), then set it in Convex:

```bash
npx convex env set GOOGLE_GENERATIVE_AI_API_KEY "your-key-here"
```

### Option B: Vercel AI Gateway (swap any provider via env vars)
```bash
npx convex env set AI_GATEWAY_API_KEY "your-gateway-key"
# Optional overrides:
# npx convex env set AI_VISION_MODEL "google/gemini-3.5-flash-lite"
# npx convex env set AI_EMBEDDING_MODEL "google/gemini-embedding-001"
```

### Optional: Lock sign-ups to your own email
```bash
npx convex env set ALLOWED_EMAIL "you@example.com"
```

---

## 3. Run Locally

```bash
npm run dev
```

Open the local URL, create your account, and start dropping files or pressing `Ctrl+V` with an image or X link!

---

## 4. Deploy to Vercel (via GitHub)

1. Push this repo to GitHub.
2. Deploy your Convex production backend:
   ```bash
   npx convex deploy
   ```
   Then set your production Convex env vars (`--prod`):
   ```bash
   npx convex env set --prod GOOGLE_GENERATIVE_AI_API_KEY "your-key-here"
   npx convex env set --prod ALLOWED_EMAIL "you@example.com"
   ```
   And run `npx @convex-dev/auth --prod` (or copy `JWT_PRIVATE_KEY` & `JWKS` to your Convex prod deployment).
3. Import the GitHub repo in **Vercel**:
   - Framework Preset: **Vite**
   - Environment Variable: `VITE_CONVEX_URL` = your **production** Convex URL (`https://<prod>.convex.cloud`)
   - Deploy! (`vercel.json` is already configured for TanStack Router SPA routes.)

---

## 5. iPhone Setup

1. Open your deployed Vercel URL in Safari on iPhone → **Share → Add to Home Screen** (installs as a full-screen PWA).
2. Open **Settings** inside the app to generate your personal Shortcut token and follow the 5-step Apple Shortcut instructions so you can save directly from the X app's Share Sheet.
