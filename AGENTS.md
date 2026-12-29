# Reaction Vault

Reaction Vault is written in [Blood](https://blood-lang.org/) (`v0.0.26`) compiled to WebAssembly (`app/` -> `prebuilt/vault.wasm`, `server/` -> `worker/server.wasm`) and runs entirely on Cloudflare Workers + D1 (SQLite) + R2.

## Workflow
- `blood check && blood lint && blood test`
- `npm run build`
- `npm run deploy`
