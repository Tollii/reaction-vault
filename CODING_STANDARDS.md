# Coding Standards (Blood)

Reaction Vault is written in **Blood (`v0.0.26`)** compiled to zero-import WebAssembly (`app/` on `blood-web`, `server/` on Cloudflare Workers) with minimal JS I/O hosts. Prefer code that explains itself. Reserve comments for invariants, wire contracts, and reasons the type system cannot express.

---

## 1. Explicit State Machines & Restrictive Types

Start with the domain type you wish you had. List each state's known facts, allowed transitions, and invalid-transition outcomes. Write the decision against that type, then follow compiler errors back to the boundary parser.

- **Model owned lifecycles as algebraic `enum`s with per-variant payloads.** Never put a `status`/`state`/`kind` field beside `Option<T>` fields, sentinel strings (`""`), or correlated booleans in domain or UI state. If two fields only exist together in one phase, they belong inside that variant's payload:
  ```blood
  // Good: invalid combinations cannot be constructed
  pub enum DeleteState {
      Idle
      PendingUndo { id: str, seq: u32 }
      Committing { id: str }
  }
  ```
- **Match exhaustively — never use `_ =>` on owned enums.** Blood's `match` enforces exhaustiveness. Name every variant explicitly so adding a new state produces a compiler error at every dispatch site. Only use `_ =>` when matching open inputs (`str`, `u32`, `web.HostEvent`).
- **Use `priv` fields to enforce construction through boundary parsers and transition gates.** In Blood, a `priv` field can only be constructed or mutated inside its own namespace. Put `priv` on validated domain types (e.g. `XPostRef`, branded IDs, or parsed tokens) so callers cannot bypass validation with raw struct literals.
- **Use refinement types and contracts where invariants are scalar.** Prefer `type Limit = u64 where self >= 1 && self <= 500` (`Limit.check(n)` at the boundary) and `requires` / `ensures` clauses over repeated defensive checks scattered across helpers.
- **Use `move` and `linear` types for one-shot transitions.** When a value represents an unconsumed resource or a state that must be transitioned exactly once (such as a staged operation or handle), take it by `move` or declare it `linear struct` so the compiler forbids double-use or silent drops.
- **Keep wire DTOs (`Wire*`) strictly at the boundary.** Only structs in boundary files (`app/wire.blood`, `server/http.blood`, `server/importer.blood`) carry `@derive(std.Json)`. Map them exhaustively into/from domain types at the edge; never serialize rich domain enums directly over JSON or leak storage column names (`r2_key`, `created_at`) into domain logic.
- **Type expected failures — never flatten outcomes into `ok: bool` + `error: str`.**
  - Use `fails { MyError }` (with a purpose-built error `enum`/`struct`, never `str`) for operations that fail out of band, propagated with `?`.
  - Return a purpose-built outcome `enum` (e.g. `ImportOutcome`, `AuthCheckOutcome`, `RouteTarget`) for non-binary domain decisions so callers must handle every branch.
  - Never use silent catch-alls (`catch { _ => () }`); handle named error variants or propagate with `_ => ?`.
- **Parse boundary strings strictly.** Match canonical wire strings in an explicit `match` returning `Option<T>` or `fails { ParseError }`. Never silently default an unknown wire value when it represents a protocol or auth decision.
- **Avoid over-typing.** Keep independent optional inputs (search filters, PATCH fields) as `Option<T>`, and brand primitives only when swapping two values of the same underlying type is a real risk (e.g. `ReactionId` vs. `UserId` vs. `R2Key`).

---

## 2. Functional Core, Deep Modules & Effect Boundaries

- **Enforce purity with `caps: []`.** Domain, UI, and protocol packages declare `caps: []` in `package.blood` — Blood statically guarantees they perform zero hidden I/O.
- **Make function signatures tight and honest:**
  - Read-borrow by default (`fn f(x: T) -> U`); require `mut` only when mutating in place, and `move` only when taking ownership.
  - Return new values or typed outcome enums from pure decisions instead of mutating unrelated global state.
  - Prefer comprehensions (`[x.id.clone() for x in xs if x.ok]`) and `for ... else` over flag-mutating loops.
  - Annotate wrapping math explicitly with `@overflow(wrap)` (hashes, PRNGs); rely on Blood's checked arithmetic everywhere else.
- **Keep modules deep, not thin wrappers.** Hide real policy, parsing, or state transitions behind a small `pub` surface (`pub` for exported API, `priv` for internals). If deleting a helper or package would only remove forwarding calls, inline it.
- **Callers own collaborator roles via `service` / `layer` and `needs { ... }`.** For native/testable Blood code that needs external capabilities (clock, storage, HTTP), define a narrow caller-owned `service` (split commands from queries) and ask for it with `needs { Role }`. Wire concrete `layer`s only at the root with `provide { ... }`.
- **WASM / JS boundary discipline:** Because `wasm32-unknown-unknown` has zero host imports, keep all decisions, routing, validation, ranking, and state transitions inside Blood (`app/`, `server/`, `lib/`). The JS files ([web/boot.js](file:///Users/andreas.tolnes/reaction-vault/web/boot.js), [lib/media/browser.js](file:///Users/andreas.tolnes/reaction-vault/lib/media/browser.js), [worker/index.js](file:///Users/andreas.tolnes/reaction-vault/worker/index.js)) must remain thin, dumb I/O bridges (DOM/media/clipboard, D1/R2, Web Crypto, outbound `fetch`) with zero business rules.
- **Explicit HTTP status codes.** Return `4xx`/`5xx` status codes on error responses — never `200 OK` with `{ "ok": false }`.

---

## 3. Visibility, Naming & Hygiene

- Mark every item and struct field explicitly `pub` or `priv`.
- Follow Blood's naming conventions (`blood guide naming`): no namespace stutter (`router.parse_url`, not `router.parse_router_url`), canonical prefixes (`as_`/`to_`/`into_`/`from_*`, `is_`/`has_`).
- Gate every change with zero warnings and zero lint findings:
  ```nu
  blood check; blood lint app server lib; blood test app server lib
  ```

---

## 4. Testing

Every new test must name the credible regression it catches and pass three checks:

1. **No tautologies.** Derive expected outputs from a worked example or spec — never from the implementation under test.
2. **No duplicate proof.** Prove each invariant once where it is owned (domain parser, reducer transition, server router/extractor). Another layer tests only its own risk (wire framing, host bridge, HTTP auth).
3. **No implementation coupling.** Assert observable outcomes (rendered state, emitted `Cmds`, HTTP response/route decision), not private helper call order.

### Test Boundaries

- **Reach states through transition gates and parsers.** In reducer and domain tests, drive `IslandHost` / `on` / `notify` / boundary parsers rather than hand-assembling impossible intermediate states.
- **Hand-written `layer` fakes only.** Use Blood's `provide { ... }` with small hand-written test layers (`Clock.Fixed`, `MemFs`, or a role fake) — never mocking frameworks.
- **Use seeded property tests (`(seed: u64, mut t: std.Tape)` or `pkg/verify`)** for parsers, URL codecs, ranking invariants, and round-trips where edge cases matter.
- **Keep failing and high-value tests.** Fix the underlying bug; never weaken or delete a failing assertion to make a build green.
