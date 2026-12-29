# Reaction Vault

Reaction Vault is written in [Blood](https://blood-lang.org/) (`v0.0.26`) compiled to WebAssembly (`app/` -> `prebuilt/vault.wasm`, `server/` -> `worker/server.wasm`) and runs entirely on Cloudflare Workers + D1 (SQLite) + R2.

Follow [CODING_STANDARDS.md](CODING_STANDARDS.md) for type design, state machines, effect boundaries, and testing.

## Workflow
- `npm run check && npm test` (Blood check, lint and tests, then the Worker tests against `worker/server.wasm`)
- `npm run build` (commit the rebuilt `prebuilt/` and `worker/server.wasm`; CI fails when they are stale)
- `npm run db:migrate` before deploying a schema change
- `npm run deploy`
- Backups, restore and scheduled jobs: [docs/operations.md](docs/operations.md)
- Traces, telemetry fields and privacy rules: [docs/observability.md](docs/observability.md)
