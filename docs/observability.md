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
| `error.type` | A failure code from below, or the error's class name | On `error` |
| `refusal` | Why the app said no, from the codes below | On refusals |
| `app.route` | Route name from `server/http.blood` | Requests |
| `actor.id` | User ID, set only after the session or ingest token checks out | Signed-in requests, `save_reaction`, `index_reaction` |
| `reaction.id` | Reaction ID, set only after ownership checks out | Requests about one reaction, item units |
| `auth.signed_in` | Whether the visitor has a valid session | `auth_me` |
| `auth.new_user` | Whether this sign-in created the account | Successful sign-in |
| `list.result_count` | Reactions returned | `reactions_list` |
| `edit.text_fields` | Changed text columns, comma-separated | `reaction_patch` |
| `edit.favorite`, `edit.work_safe` | Whether the edit set that switch | `reaction_patch` |
| `search.mode` | `hybrid`, or `keyword` when no query embedding was available | `search` |
| `search.embedding_failure` | Why the query embedding failed | `search` that fell back to keywords |
| `search.query_length` | Characters in the query | `search` |
| `search.candidate_count` | Reactions ranked | `search` |
| `search.result_count` | Reactions returned | `search` |
| `ingest.body` | `json`, `form` or `raw` | `ingest` |
| `import.source` | `x_post` or `link` | Imports and previews |
| `import.x_source` | Who answered for an X post: `fxtwitter`, `syndication` or `none` | X posts |
| `import.saved_count`, `import.duplicate_count` | Items saved, and items already in the vault | Finished imports |
| `save.outcome` | `created`, `duplicate` or `restored` from trash | `save_reaction` |
| `media.mime_type`, `media.bytes` | Type and size of the file, from its contents | `save_reaction` |
| `media.still` | Preview still: `uploaded`, `made`, `failed` or `none` | `save_reaction` of a new file |
| `index.outcome` | `ready`, `failed`, `skipped` (no AI key), or `not_claimed` (another run has it) | `index_reaction` |
| `index.job` | `full`, or `embed` when only the search vector is rebuilt | Claimed `index_reaction` |
| `index.attempt` | Attempt number | Claimed `index_reaction` |
| `index.input` | What the model saw: `file`, `still`, or `text` for no media | `index_reaction` that ran |
| `ai.vision_provider`, `ai.embedding_provider` | `gemini` or `ai_gateway`, whichever answered | When one answered |
| `ai.gateway_credential` | Whose key AI Gateway used: `byok` (ours) or `system` (Vercel's) | When AI Gateway captioned an image and said so |
| `queue.due_count` | Indexing jobs waiting (at most 40 per sweep) | `sweep_index_queue` |
| `queue.added_count` | Items queued again by the user | `reactions_reindex_missing` |
| `backup.due_count` | Reactions without a backup (at most 40 per run) | `backup_media` |
| `backup.missing_count` | Files that were gone from the media bucket | `backup_reaction` |
| `dump.statement_count` | SQL statements in the database dump | `backup_database` |
| `purge.reaction_count`, `purge.media_count` | Reactions and files removed for good | `purge_trash` |
| `purge.backup_count` | Expired backup files removed | `delete_expired_backup_media` |

### Refusal codes

| Code | Meaning |
| --- | --- |
| `not_authenticated` | No valid session |
| `sign_in_cancelled` | Google sent the visitor back without a code |
| `sign_in_state_mismatch` | The callback did not come from the browser that started it |
| `sign_in_expired` | The sign-in took longer than 10 minutes |
| `email_not_verified` | Google has not verified the email |
| `missing_ingest_token` | `/ingest` without a token |
| `invalid_ingest_token` | `/ingest` with an unknown token |
| `method_not_allowed` | `/ingest` with something other than POST |
| `route_not_found` | Unknown API route |
| `reaction_not_found` | Missing, or owned by someone else |
| `media_not_found` | No such file |
| `range_not_satisfiable` | A byte range outside the file |
| `rate_limited` | Too many requests in a minute |
| `daily_limit` | Too many new reactions today |
| `vault_full` | The account is at its reaction limit |
| `file_too_large` | Over 25 MB |
| `unsupported_file` | Not a supported image, GIF or video |
| `missing_file` | Upload without a file |
| `missing_url` | Import without a link |
| `empty_body` | Nothing was sent |
| `invalid_json` | The body was not a JSON object |
| `link_unreachable` | The link did not answer, or answered with an error |
| `no_media_at_link` | The page shares no image, GIF or video |
| `no_frame_selected` | No item was picked from the post |
| `not_a_post` | An X link that is not a post |
| `post_has_no_media` | The post is text only |
| `post_unavailable` | The post is private, protected or deleted |
| `post_not_readable` | X answered in a form the app does not understand |
| `x_unreachable` | Neither X source answered |

### Failure codes

| Code | Meaning |
| --- | --- |
| `vision_failed` | No provider described the image |
| `vision_unreadable` | The description was not in the expected form |
| `embedding_failed` | No provider returned a search vector |
| `index_interrupted` | Indexing was cut off on every attempt |
| `google_not_configured` | The Google client ID or secret is missing |
| `google_token_failed` | Google rejected the sign-in code |
| `google_profile_failed` | Google did not return the profile |

### Questions worth asking

| Question | Filter |
| --- | --- |
| What broke? | `outcome = error`, grouped by `error.type` |
| Is AI tagging healthy? | `index_reaction` spans, grouped by `index.outcome` |
| Is Claude captioning, on our own key? | `index_reaction` spans, grouped by `ai.vision_provider` and `ai.gateway_credential` |
| Is search losing its smart half? | `app.route = search`, grouped by `search.mode` |
| Is the main X source failing? | Grouped by `import.x_source` |
| Did last night's backup run? | `backup_database` spans in the last day |

### Privacy

- Technical IDs only. No names, emails, notes, captions, search text, file names or tokens.
- Error messages can hold the input that failed, so only the error type or failure code and stack frames are recorded.
- The platform stores full URLs. The query string is removed from the app's own request spans. For outgoing calls it can't be, so credentials go in headers, never in URLs, and a test checks that.
- Links that people import are recorded as the address of the outgoing call.
- The platform adds approximate location (country, city) and browser type to each request.

## Enforcement

`worker/worker_tests.mjs` runs the Worker against a stand-in tracer (`worker/test_tracing.mjs`). It fails when anything outside `worker/telemetry.js` logs or opens spans, and when a field or code is recorded but missing from the tables above, or the other way round.

## Deliberately left out

- **The browser app.** One user-facing page and short sessions; server spans cover every call it makes.
- **Request fields on platform spans.** Cloudflare offers no hook to copy `actor.id` onto its `fetch` and D1 spans. They share the trace ID.
- **`traceparent` on outgoing calls.** They all go to third parties.
