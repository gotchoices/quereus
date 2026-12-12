description: An application that keeps photos, video or documents in a table had every byte of them inside the row. The engine now has the declarations a storage module needs to keep that content outside the row instead, with the row holding only a short reference, and to read and write the content as a stream.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/vtab/content-store.ts               # NEW: ContentStore + option/result types, resolveContentReadRange, clipContentRange
  - packages/quereus/src/types/logical-type.ts               # LogicalType.contentReference
  - packages/quereus/src/types/registry.ts                   # assertValidContentReferenceDeclaration, called from registerType
  - packages/quereus/src/vtab/module.ts                      # VirtualTableModule.getContentStore?
  - packages/quereus/src/core/table-handle.ts                # Table keeps the Database; Table.getContentStore()
  - packages/quereus/src/core/database.ts                    # getTable passes `this` to the Table constructor
  - packages/quereus/src/common/errors.ts                    # ContentCorruptError
  - packages/quereus/src/index.ts                            # the new types, the two helpers, ContentCorruptError
  - packages/quereus-isolation/src/hook-policy.ts            # getContentStore: 'mirrors'
  - packages/quereus-isolation/src/isolation-module.ts       # the field + the forward in wireSchemaLifecycleForwards
  - packages/quereus/test/content-store-contract.spec.ts     # NEW: 19 cases over the two helpers and the registration check
  - docs/module-content-store.md                             # NEW: the topic document
  - docs/module-authoring.md, docs/module-capabilities.md, docs/usage.md, docs/usage-types.md, docs/errors.md, docs/types.md, docs/stability.md, docs/.stability.json, packages/quereus/README.md
----

# Landed: the content-store contract and table routing

The engine's part of keeping large content outside a table's rows. Nothing in the parser, planner, runtime, change capture or sync changed: a reference is an ordinary text value, and every addition is a declaration, a forward or a getter. Implemented by `ticket(implement): content-store-contract-and-table-routing`; reviewed and amended in this pass.

## What a module author now has

- **`LogicalType.contentReference?: true`** — marks a type whose values are references to content kept outside the row. `TypeRegistry.registerType` refuses it on a type whose `physicalType` is not `TEXT`, which is what makes "a row holds a reference, never content" hold for every registered reference type. Nothing in planning or execution reads the flag.
- **`ContentStore`** (`put` / `stat` / `read`) with its option and result types, plus the two shared helpers `resolveContentReadRange` (option check and defaults) and `clipContentRange` (half-open `[start, end)` arithmetic), in `packages/quereus/src/vtab/content-store.ts`. The file names no `Blob`, `ReadableStream` or `Buffer`, so the contract holds on Node, browsers, Hermes and NativeScript.
- **`VirtualTableModule.getContentStore?(db, schemaName, tableName)`** — declared rather than duck-typed, so `@quereus/isolation`'s policy record cannot compile until the member is classified. Synchronous and I/O-free by contract.
- **`Table.getContentStore()`** — how a host reaches a table's store. The `@internal` `Table` constructor gained a fourth parameter, `db: Database`, kept as a private field; `Database.getTable` is the only construction site and passes `this`.
- **`ContentCorruptError`** (`StatusCode.CORRUPT`, carries `ref`).
- **The isolation wrapper mirrors the capability**: `getContentStore: 'mirrors'` in `WRAPPER_HOOK_POLICY`, with the forward assigned in `wireSchemaLifecycleForwards` only when the underlying module has it.
- **`docs/module-content-store.md`** (Experimental) is the whole contract: the nine rules, what the engine adds, how to declare a reference type, how to provide a store, the normative `[P*]` / `[S*]` / `[D*]` / `[L*]` / `[T1]` / `[U1]` guarantees, the holding period, reading through a view or lens, the errors, the current limitations, what other systems did, and the rejected alternatives.

Deliberately absent: there is no error class for "content is not on this machine". Its status code is a maintainer's decision (`status-code-for-content-not-held-on-this-machine`), so the document names the state and no class.

## Review findings

### Checked

- **The whole implement diff, read before the handoff summary**: `content-store.ts`, `module.ts`, `table-handle.ts`, `database.ts`, `errors.ts`, `registry.ts`, `logical-type.ts`, `index.ts`, the two isolation files, the new spec, and all nine documents.
- **Routing, at runtime, bare and wrapped** — the handoff's largest named gap, since no in-tree module implements `getContentStore`. Throwaway probe modules (since deleted) confirmed all four cases in both compositions: a module returning a store gives that exact object through `db.getTable(...)!.getContentStore()`; the same module returning `undefined` for a second table gives `undefined`; a plain `MemoryTableModule` table gives `undefined` with the hook never called; and a view gives no handle at all. The hook received `main.withstore` / `main.nostore` — the stored spelling, as the document claims.
- **The parity guard really covers the new entry.** `hook-parity.spec.ts`'s last block iterates `WRAPPER_HOOK_POLICY` and builds a backend carrying a member under every `'mirrors'` key, so `getContentStore` is asserted absent over a backend without it and present over one with it, with no edit to that file. The handoff's claim holds.
- **No other module owes a forward.** The only other `VirtualTableModule` implementors are `MemoryTableModule`, `StoreModule` and the manifest module; `StoreModule` detects *being* wrapped (`registered.vtabModule !== this && wrapper?.underlying !== this`) rather than wrapping, so `IsolationModule` is still the tree's only wrapper.
- **The `registry.ts` import consolidation introduces no runtime cycle.** It makes a previously type-only import of `logical-type.js` a value import (for `PhysicalType`), but `logical-type.ts` itself has no runtime imports at all.
- **`ContentCorruptError` matches the file's conventions** (`QuereusError` subclass, explicit `name`, `Object.setPrototypeOf`), and `StatusCode.CORRUPT` was already in `errors.md`'s status-code table.
- **`yarn docs:check`, `yarn lint`, `yarn test`** — see *Validation* below.

### Fixed in this pass (minor)

- **`docs/usage.md` § `db.getTable` enumerated the handle's members and omitted the new one.** That line is the API reference a host reads for what a `Table` exposes, and it listed `schemaName`, `tableName`, `schema`, `moduleName` and `getEventEmitter()` only. Added `getContentStore()` with a link.
- **`docs/module-authoring.md` § Identifier casing in module-facing calls lists "the whole hook surface" whose arguments arrive in their stored spelling, and omitted `getContentStore`** — while `docs/module-content-store.md` cites exactly that section for it. Added it to the list; the claim is true (the hook is handed `TableSchema.schemaName` / `.name`, confirmed by the probe above).
- **`[D1]` and `[D2]` of the store contract could not both be satisfied by the obvious implementation, and the document never said so.** `[D1]` requires `read` never to throw and to deliver every failure through its iterator; `[D2]` requires it to call `resolveContentReadRange`, which throws synchronously. A store written as `read(ref, o) { const r = resolveContentReadRange(o); return this.stream(ref, r); }` therefore breaks `[D1]` while following `[D2]` to the letter. `[D1]` now names the form that satisfies both — an `async function*`, whose body does not run until the consumer's first `next()` — and `resolveContentReadRange`'s own doc comment carries the same warning at the site a store author reads it from.

### Recorded as a tripwire, not a ticket

- **`clipContentRange` does not validate `size`.** The implementer flagged this for a second opinion. Second opinion: leave it. `size` is the store's own byte count rather than caller input, a check would run on every read, and a bogus size yields a nonsensical-but-empty range rather than silent wrong bytes. Recorded as an accepted-tradeoff `NOTE:` at the function, with its revisit condition, so the next reviewer meets the decision instead of re-filing it.

### Checked and deliberately left alone

- **No test added for `Table.getContentStore()` routing.** The plan settled this ("verified by the type `?.` and by inspection"); the inspection is what the runtime probe above performed, bare and wrapped. One line of optional-call delegation, whose three arguments are all type-checked and whose presence parity already has a structural guard, does not earn a permanent test.
- **`ContentStat.size` is `size?: number` with "present whenever `locality` is 'here'" in prose only.** A discriminated union on `locality` would make that compile-enforced — rung 1 of the ladder — but the flat shape is the plan ticket's specified verbatim wording, no implementation exists to migrate, and `content-store-conformance-suite` checks `[S1]`–`[S3]` at runtime where a JavaScript store lives anyway. Not re-opened.
- **`clipContentRange` returns an inline `{ start, end }` rather than a named exported interface**, so an out-of-tree store cannot name the type except as `ReturnType<typeof clipContentRange>`. Also the plan's verbatim signature; the asymmetry with the exported `ContentReadRange` is cosmetic.
- **The 19 test cases: none cut, none added.** They are table-driven over two pure functions and over `registerType`, and every case pins a real boundary choice (safe-integer, fractional, `NaN`, `Infinity`, zero length, an offset at and past the end, empty content, a non-TEXT reference type). None restates the implementation and none verifies a mock.
- **`cs_good_ref_type` stays in the process-wide registry for the life of the test process.** Harmless: the only test that enumerates the registry (`type-system.spec.ts`, "should report registered type names") asserts with `include`, never an exact list.
- **`docs/.stability.json` places the new entry out of alphabetical order** (`module-content-store` before `module-committed-reads`). Nothing enforces ordering, and the `docs` map already carries eight other out-of-order entries (`module-authoring-*`, `sql-select*`); re-sorting it here would be churn in a file this ticket barely touches.
- **`Table` now retains the `Database`, and its `@internal` constructor gained a required fourth parameter.** Both honestly declared in the handoff. `Database.getTable` is the tree's only construction site, and `AGENTS.md` says backwards compatibility is not yet a concern.
- **A handle used after `drop table` or `db.close()`.** The class comment already states the handle is a snapshot and that the module decides what its store does then; no second note needed.

### Major findings: none

No ticket filed, and this is not "looks good": the diff is declarations, one forward and one getter, every behavioural path was exercised at runtime in both compositions, and the three real gaps were documentation that had drifted out of step with the new member — each a one-line fix at its own site, so none of them met the filing bar.

## Validation

| Command | Result |
| --- | --- |
| `yarn docs:check` | OK — links resolve, invariants well-formed, sizes within ratchet, tiers declared. Five near-cap notices, all pre-existing files (`invariants.md`, `materialized-views.md`, `module-authoring.md`, `optimizer-fd.md`, `types.md`); no failure. |
| `yarn lint` | clean (`packages/quereus` eslint + the `tsconfig.test.json` pass; every other package is the intentional no-op) |
| `yarn test` | exit 0 — 11,373 passing in `@quereus/quereus`, 484 in `@quereus/isolation`, 0 failing anywhere |

No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.

## What is still open, by design

- **The store contract is documented, not enforced.** Every `[P*]` / `[S*]` / `[D*]` / `[L*]` / `[T1]` / `[U1]` guarantee is normative prose with nothing checking it. `content-store-conformance-suite` cites these bracketed codes in its failure messages, so renaming or renumbering one goes stale there.
- **No built-in module provides a store.** The capability exists for storage modules outside this repository; neither the memory module nor `@quereus/store` implements it.
- **Nothing refuses a reference column on a table with no store** — `reference-column-refused-without-a-content-store`.
- **No error class for content that is not on this machine** — `status-code-for-content-not-held-on-this-machine`, blocked on a maintainer's choice of status code.
- **`types.md` is 35 words from its 12,000-word cap** and `module-authoring.md` 393. The next addition to either has to go somewhere else.
- **`docs/module-content-store.md` is the single home for a contract two sibling tickets will extend.** At about 3,800 words against the 12,000 cap it has room, but watch it on those.
