# Observability

Last swept: 2026-12-29

## Where telemetry goes

Cloudflare Workers Traces, configured under `observability` in `wrangler.jsonc`. There is no SDK, exporter, key or environment variable. Traces are in the Cloudflare dashboard under the Worker's Observability tab and are kept for 7 days.

Workers Logs is on for uncaught exceptions only. Invocation logs are off: the root span already describes each request, and those logs would store sign-in callback URLs with their codes.

Traces can also be sent to any OpenTelemetry backend later by adding a destination in the dashboard and naming it in `observability.traces.destinations`. No code changes.

### Viewing traces locally

`npm run dev` records traces too. Query them with SQL:

```sh
curl -X POST http://localhost:8787/cdn-cgi/local/explorer/api/local/observability/query \
  -H 'Content-Type: application/json' \
  -d '{"sql":"SELECT name, outcome, duration_ms, json(attributes) FROM spans WHERE parent_id IS NULL LIMIT 20"}'
```

## Tracing

Cloudflare opens the root span of every request and cron run, and spans for each `fetch`, D1, R2 and Images call. `worker/telemetry.js` adds what only the app knows, and is the only file that touches the tracer:

- `enrich("reaction.id", id)` adds a field to the current unit of work, from anywhere in the call chain.
- `recordError(err)` goes where an error is handled. An error that escapes its unit is recorded without it.
- `unitOfWork("purge_trash", async (env, cutoff) => { … })` wraps a job or batch item at its definition, never at the call site.

### Units of work

| Unit | Span |
| --- | --- |
| HTTP request | The root span, renamed to method and route: `POST search` |
| Cron run | The root span, `scheduled` |
| Scheduled job | `sweep_index_queue`, `backup_media`, `backup_database`, `purge_trash`, `delete_expired_backup_media`, `delete_expired_sessions` |
| One item | `save_reaction`, `index_reaction`, `backup_reaction` |

Do not open spans for I/O (the platform does) or for pure computation. Cloudflare cannot start a second root inside one invocation, so jobs and items are child spans in the same trace. Each still has its own fields and outcome.

### Sampling

Every trace is kept (`head_sampling_rate: 1`). If volume ever matters, note that Cloudflare samples at the start of a request, so a lower rate also drops errors.

## Wide events

The span of a unit of work is its event; there is no separate log line. `outcome` is set when the unit ends:

- `success`: it finished, including when the answer was a refusal such as 401 or 429.
- `error`: something failed. The span status is `error` and `error.type` says what.

A client that disconnects shows up as the platform's own `cloudflare.outcome`.

### Schema

| Field | Meaning | When present |
| --- | --- | --- |
| `outcome` | `success` or `error` | Always |
| `error.type` | Error class name | On `error` |
| `refusal` | Fixed code for an expected refusal, the first argument of `UserError` | When the app said no |
| `app.route` | Route name from `server/http.blood` | Requests |
| `actor.id` | User ID, set only after the session or ingest token checks out | Signed-in requests, `index_reaction` |
| `reaction.id` | Reaction ID, set only after ownership checks out | Requests about one reaction, item units |

### Privacy

- Technical IDs only. No names, emails, notes, captions, search text, file names or tokens.
- Error messages can hold the input that failed, so only the error type and stack frames are recorded.
- The platform stores full URLs. The query string is removed from the app's own request spans. For outgoing calls it can't be, so credentials go in headers, never in URLs, and a test checks that.
- Links that people import are recorded as the address of the outgoing call.
- The platform adds approximate location (country, city) and browser type to each request.

## Enforcement

`worker/worker_tests.mjs` runs the Worker against a stand-in tracer (`worker/test_tracing.mjs`) and fails when anything outside `worker/telemetry.js` logs or opens spans.

## Deliberately left out

- **The browser app.** One user-facing page and short sessions; server spans cover every call it makes.
- **Request fields on platform spans.** Cloudflare offers no hook to copy `actor.id` onto its `fetch` and D1 spans. They share the trace ID.
- **`traceparent` on outgoing calls.** They all go to third parties.
