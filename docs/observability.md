# Observability

Last swept: 2026-12-09

## Where telemetry goes

- **Backend:** Honeycomb Free (EU region, `https://api.eu1.honeycomb.io`), chosen by the repository owner for native high-cardinality wide-event querying on trace spans (20M events/month, 60-day retention).
- **Vendor neutrality:** Application code uses standard OpenTelemetry SDKs (`@opentelemetry/sdk-trace` + `@opentelemetry/exporter-trace-otlp-http`) and standard `OTEL_*` environment variables. Switching backend requires only changing env vars, with zero code changes.
- **No endpoint configured:** In development (`OTEL_DEPLOYMENT_ENVIRONMENT !== "production"`), spans print to the console (Convex Node/Edge) or stay silent unless `VITE_OTEL_CONSOLE=true` (browser). In production, the app still runs and propagates trace IDs without exporting.

| Variable | Where | Purpose |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Convex (dev/prod/preview) & Vercel | OTLP base URL (`https://api.eu1.honeycomb.io`) |
| `OTEL_EXPORTER_OTLP_HEADERS` | Convex (dev/prod/preview) & Vercel | Auth header (`x-honeycomb-team=<ingest-key>`) |
| `OTEL_SERVICE_NAME` | Convex | Service identifier (`reaction-vault-convex`) |
| `OTEL_DEPLOYMENT_ENVIRONMENT` | Convex | `development`, `preview`, or `production` |
| `OTEL_TRACES_SAMPLER` | Convex | Explicit sampler (`parentbased_always_on`) |
| `OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT` | Convex | Attribute cap (`256`, raised for wide events) |
| `OTEL_SDK_DISABLED` | Convex & Vercel | Set to `true` to disable tracing completely |

### Viewing traces locally

Start a single-container local OTLP viewer (Grafana LGTM stack) and point `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`:

```bash
docker run --rm -p 3000:3000 -p 4318:4318 grafana/otel-lgtm
```

Open `http://localhost:3000` (Explore -> Tempo) to inspect traces locally.

## Tracing

- **Convex Node actions (`"use node";`):** SDK setup lives in `convex/telemetry/sdk.ts`; the sole tracer module is `convex/telemetry/tracing.ts` (`traced()`, `runActionSpan()`, `setRequestContext()`, `tracedFetch()`, `getActiveTraceCarrier()`).
- **Convex V8 HTTP actions:** Lightweight W3C `traceparent` + OTLP/HTTP JSON exporter lives in `convex/telemetry/edge.ts` (`runHttpActionSpan()`).
- **Browser SPA:** SDK setup lives in `src/telemetry/sdk.ts`; the sole client tracer module is `src/telemetry/tracing.ts` (`tracedClient()`, `runClientActionSpan()`, `tracedClientFetch()`).
- **AI SDK spans:** `generateText` and `embed` in `convex/ai.ts` enable `experimental_telemetry: { isEnabled: true, recordInputs: false, recordOutputs: false }` so model calls nest directly inside active OpenTelemetry traces without exporting raw prompts, image bytes, search queries, or embedding vectors.

Example (tracing at the definition):

```ts
export const fetchViaFxTwitter = traced(
  "importer.fetchViaFxTwitter",
  async (user: string, id: string) => {
    const res = await tracedFetch(`https://api.fxtwitter.com/${user}/status/${id}`);
    // ...
  },
);
```

- **Lint rule:** `npm run lint` runs `scripts/lint-observability.mjs` (also enforced in `.github/workflows/ci.yml`). It fails the build if:
  1. An exported async function or Convex action/route handler in a traced layer is not wrapped with a tracing helper.
  2. Any file outside `convex/telemetry/tracing.ts` or `src/telemetry/tracing.ts` calls `.startSpan()`, `.startActiveSpan()`, or `.getTracer()`.
  3. Any file outside `convex/telemetry/edge.ts` (development console span fallback) calls `console.log`/`info`/`warn`/`error`/`debug`/`trace`. Use `enrich()`, `enrichClient()`, or `scripts/logger.mjs` instead.

### Traced layers

Checked mechanically by `scripts/lint-observability.mjs`:

- `convex/ai.ts` — AI vision analysis, embedding generation, semantic search actions and their I/O helpers.
- `convex/importer.ts` — X/Twitter metadata fetchers, media downloader, and URL import actions.
- `convex/http.ts` — HTTP ingress handlers (`POST /ingest`).
- `api/*.ts` — Vercel serverless routes.
- `src/lib/media.ts` — Browser media fetch, clipboard copy, share, and download I/O helpers.

Pure synchronous helpers (URL parsing, MIME sniffing, filename formatting, client filtering) are intentionally not traced.

### Opting a function out

Place a comment immediately above the declaration with a mandatory reason (at least 5 characters):

```ts
// otel-ignore-next-line: CORS preflight OPTIONS handler performs no I/O or business logic
export const ingestOptionsHandler = async (): Promise<Response> => { ... };
```

### Request context

Copied onto the root span and every child span by `RequestContextProcessor` (Node) and `ClientContextProcessor` (Browser):

| Field | Set where |
| --- | --- |
| `request.id` | Generated or extracted from `x-request-id` / carrier at action or HTTP entry |
| `user.id` | Set immediately after `getAuthUserId` / `resolveIngestToken` / `currentUser` resolves |
| `http.route` | Set at `runHttpActionSpan` (`/ingest`) and `runClientActionSpan` (`window.location.pathname`) |
| `reaction.id` | Set at `indexReaction` entry and `ui.useReaction` client action |
| `source.host` | Set at `importFromXUrl` and `importFromUrlInternal` entry |

Reaction Vault is a single-owner personal application, so there is no `tenant.id` field.

### Sampling

**Every trace is kept** (`OTEL_TRACES_SAMPLER=parentbased_always_on`, set explicitly via environment variables and `ParentBasedSampler({ root: new AlwaysOnSampler() })`). At personal-app traffic volumes, keeping 100% of traces preserves exact counts well within Honeycomb Free's 20M events/month quota.

### Clients

- **SDK:** `@opentelemetry/sdk-trace` + `@opentelemetry/exporter-trace-otlp-http` initialized in `src/telemetry/sdk.ts` before React mounts (`src/main.tsx`).
- **Export proxy:** Production browser spans export to `/api/otel` (`api/otel.ts`, Vercel serverless function), which requires a same-origin `Origin` (or `Referer`) header matching `Host`, caps payload size at 256 KB, and applies per-IP rate limiting with periodic eviction before forwarding with server-side `OTEL_EXPORTER_OTLP_HEADERS`. No Honeycomb key ever enters the client bundle.
- **Propagation:** `tracedClientFetch` injects W3C `traceparent` only on calls to own HTTP origins (`window.location.origin` and `*.convex.site`, deliberately excluding `*.convex.cloud` storage URLs to avoid CORS preflights), never third parties. On the server, `tracedFetch` also omits trace headers on third-party hosts by default (`propagate: false`). Browser actions pass an explicit `ClientActionScope` context across `await` boundaries so concurrent user actions never share state or lose parent-child nesting. Convex actions (`semanticSearch`, `importFromXUrl`) and upload mutations (`createFromUpload`) accept optional `traceparent` + `requestId` so browser actions connect directly to backend and AI SDK spans.
- **Flushing:** Flushes on `visibilitychange` (to `hidden`) and `pagehide`.
- **Privacy and consent:** Personal single-owner app behind authentication; query strings and fragments are stripped from `url.full`, input values and emails are never recorded, and only opaque `user.id` is attached after sign-in.

## Wide events

- **Where the event lives:** **The root span is the wide event.** Honeycomb natively indexes and groups by arbitrary high-cardinality span attributes (up to 2,000 per span at zero extra event cost), so emitting one enriched root span per unit of work gives us a single store and eliminates duplicate billing. `OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT=256` is configured on Convex deployments.
- **How handlers enrich it:**
  - Convex Node actions: `enrich(fields)` in `convex/telemetry/wideEvent.ts` merges nested business context into the active request's wide event and writes flattened dotted keys directly onto the root span (reachable even from inside child `traced()` helpers).
  - Convex V8 HTTP ingress: `span.enrich(fields)` on `EdgeSpanHandle` in `convex/telemetry/edge.ts`.
  - Browser user actions: `enrichClient(fields)` in `src/telemetry/wideEvent.ts`.
  - Build/CI scripts (`scripts/vercel-build.mjs`, `scripts/vercel-ignore-build.mjs`): run outside runtime OTel traces and emit one structured JSON wide event per run through the single shared logger in `scripts/logger.mjs` (`info` and `error` levels only).
- **Units of work that emit a wide event:** `ai.indexReaction`, `ai.semanticSearch`, `importer.importFromXUrl`, `importer.importFromUrlInternal`, `POST /ingest`, browser `ui.uploadReactions` / `ui.semanticSearch` / `ui.importFromXUrl` / `ui.useReaction`, and Vercel build/ignore scripts.

### Schema

| Field | Meaning | Always present |
| --- | --- | --- |
| `request.id` | Unique per-request/action correlation ID | Yes |
| `user.id` | Opaque Convex user ID (never email) | After auth |
| `outcome` | `success`, `error`, or `client_error` | Yes |
| `duration_ms` | Wall-clock duration of the unit of work | Yes |
| `env.runtime` / `env.node_version` | Runtime metadata (`service.name`, `service.version`, `deployment.environment.name`, `vcs.ref.head.revision`, `cloud.region` live on OTel resource) | Yes (Node) |
| `error.type` / `error.message` / `error.code` / `error.provider_status` / `error.retriable` | Exception class, message, error code, upstream HTTP status, and retriability on failure | On error |
| `http.route` / `http.response.status_code` | Route pattern and final HTTP status | HTTP & client actions |
| `reaction.id` / `reaction.media_type` / `reaction.mime_type` / `reaction.sfw` | Reaction identity, media classification, work-safe status | Reaction units of work |
| `ai.provider` / `ai.byok` / `ai.vision_model` / `ai.embedding_model` / `ai.usage.*` / `ai.embedding_tokens` / `ai.vision_ran` / `ai.embedded` / `ai.ocr_detected` / `ai.vibe_count` | AI Gateway vs direct provider, BYOK state, model IDs, token counts, indexing outcome | `ai.indexReaction` & `ai.semanticSearch` |
| `feature_flags.ai_gateway` / `feature_flags.ai_gateway_byok` | Active runtime routing flags for rollout comparison & tail sampling | `ai.indexReaction` & `ai.semanticSearch` |
| `search.mode` / `search.query_length` / `search.text_hit_count` / `search.vector_hit_count` / `search.result_count` / `search.vector_degraded` | Hybrid vs keyword search diagnostics (length only, never raw query) | `ai.semanticSearch` |
| `import.source_type` / `import.extractor` / `import.imported_count` / `import.total_bytes` | X (`fxtwitter`/`syndication`) or direct URL import stats | `importer.*` |
| `auth.method` / `auth.authenticated` / `ingest.payload_format` / `ingest.bytes` / `ingest.imported_count` | `/ingest` auth method and payload shape (never token value) | `POST /ingest` |
| `upload.file_count` / `upload.uploaded_count` / `upload.skipped_count` / `upload.total_bytes` | Browser batch upload counts | `ui.uploadReactions` |

### Sampling

**Current state: OFF (keep 100% of events).** When `OTEL_TAIL_SAMPLING_ENABLED=true`, `TailSamplingSpanProcessor` (`convex/telemetry/wideEvent.ts`) buffers child spans per trace until the Convex Node action's root span ends, evaluates `shouldSample()`, and either **drops the entire local trace (root + all children, zero orphans)** or exports every kept span stamped with Honeycomb's integer `SampleRate` (`1` for always-keep paths, `Math.round(1 / share)` for random-keep paths, e.g. `20` for 5%):

1. **Always keep errors:** `outcome === "error"`, `error` present, or `status_code >= 500` (`SampleRate = 1`).
2. **Always keep slow units of work (per-operation p99 thresholds):** `ai.indexReaction` >= `8000` ms, `ai.semanticSearch` >= `1500` ms, `importer.*` >= `5000` ms, fallback `OTEL_SAMPLING_SLOW_THRESHOLD_MS` (`3000` ms) (`SampleRate = 1`).
3. **Always keep VIP users and active rollout feature flags:** `user.id` in `OTEL_SAMPLING_VIP_USER_IDS` or enriched `feature_flags.*` matching `OTEL_SAMPLING_FEATURE_FLAGS` (e.g. `ai_gateway`, `ai_gateway_byok`) (`SampleRate = 1`).
4. **Random share of healthy fast traffic:** `OTEL_SAMPLING_HEALTHY_RATE` (default `0.05` = 5%, `SampleRate = 20`).

Honeycomb automatically weights counts and aggregations using integer `SampleRate`. Note that local per-trace tail sampling operates on Convex Node action traces; if cross-hop tail sampling across browser + V8 `/ingest` + Node is ever needed at scale, run a downstream OTel Collector or Honeycomb Refinery in front of the backend.

## Deliberately left out

- **Convex V8 queries and mutations (`convex/reactions.ts`, `convex/settings.ts`, `convex/auth.ts`):** Convex's deterministic V8 query/mutation runtime forbids outbound network calls (`fetch`), so these functions cannot push OTLP spans directly. They propagate `traceparent` and `requestId` into scheduled Node actions (`indexReaction`), and client-initiated operations are covered by the browser root spans.
- **Personal data and secrets:** Emails, passwords, ingest tokens (`Authorization`, `X-Ingest-Token`), raw query text, and uploaded media/request bodies are excluded from span attributes.

## Background

- The `logging-best-practices` agent skill by Boris Tane, which sets this project's logging rules
- [Logging Sucks](https://loggingsucks.com/) by Boris Tane
- [Observability wide events 101](https://boristane.com/blog/observability-wide-events-101/) by Boris Tane
- [Canonical log lines](https://stripe.com/blog/canonical-log-lines) on the Stripe blog
