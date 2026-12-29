# Reaction Vault

Reaction Vault is written in [Blood](https://blood-lang.org/) (`v0.0.26`) compiled to WebAssembly (`app/` -> `prebuilt/vault.wasm`, `server/` -> `worker/server.wasm`) and runs entirely on Cloudflare Workers + D1 (SQLite) + R2.

Follow [CODING_STANDARDS.md](CODING_STANDARDS.md) for type design, state machines, effect boundaries, and testing.

## Workflow
- `blood check && blood lint app server lib && blood test app server lib`
- `npm run build`
- `npm run deploy`
