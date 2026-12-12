description: An application that keeps photos, video or documents in a table had every byte of them inside the row. The engine now has the declarations a storage module needs to keep that content outside the row instead, with the row holding only a short reference, and to read and write the content as a stream.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/vtab/content-store.ts              # NEW: ContentStore + option/result types, resolveContentReadRange, clipContentRange
  - packages/quereus/src/types/logical-type.ts              # LogicalType.contentReference
  - packages/quereus/src/types/registry.ts                  # assertValidContentReferenceDeclaration, called from registerType
  - packages/quereus/src/vtab/module.ts                     # VirtualTableModule.getContentStore?
  - packages/quereus/src/core/table-handle.ts               # Table keeps the Database; Table.getContentStore()
  - packages/quereus/src/core/database.ts                   # getTable passes `this` to the Table constructor
  - packages/quereus/src/common/errors.ts                   # ContentCorruptError
  - packages/quereus/src/index.ts                           # the new types, the two helpers, ContentCorruptError
  - packages/quereus-isolation/src/hook-policy.ts           # getContentStore: 'mirrors'
  - packages/quereus-isolation/src/isolation-module.ts      # the field + the forward in wireSchemaLifecycleForwards
  - packages/quereus/test/content-store-contract.spec.ts     # NEW: 19 cases, listed below
  - docs/module-content-store.md                            # NEW: the topic document (3,735 words)
  - docs/module-authoring.md, docs/module-capabilities.md, docs/usage-types.md, docs/errors.md, docs/types.md, docs/stability.md, docs/.stability.json, packages/quereus/README.md
----

# Review: the content-store contract

## What landed

The engine's part of keeping large content outside a table's rows. Nothing in the parser, planner, runtime, change capture or sync changed — a reference is an ordinary text value, and every addition is a declaration, a forward or a getter.

- **`LogicalType.contentReference?: true`** (`types/logical-type.ts`, in the `// Metadata` block). Marks a type whose values are references. Nothing in planning or execution reads it.
- **`assertValidContentReferenceDeclaration`** (`types/registry.ts`), called from `TypeRegistry.registerType` beside `assertValidQuantityDeclaration`. Refuses `contentReference` on a type whose `physicalType` is not `TEXT`, with `QuereusError(StatusCode.ERROR)` naming the type. This is what makes "a row holds a reference, never content" hold for every registered reference type. The import of `logical-type.js` was consolidated to `import { PhysicalType, type LogicalType }`, matching `builtin-types.ts` / `json-type.ts`.
- **`vtab/content-store.ts`** (new): `ContentStore` (`put` / `stat` / `read`), `ContentLocality`, `ContentPutOptions`, `ContentPutResult`, `ContentStatOptions`, `ContentStat`, `ContentReadOptions`, `ContentReadRange`, and the two shared helpers `resolveContentReadRange` (option check + defaults, throwing `MisuseError`) and `clipContentRange` (half-open `[start, end)` arithmetic). Its only import is `MisuseError`; it names no `Blob`, `ReadableStream` or `Buffer`, so it holds on Hermes / browsers / NativeScript.
- **`VirtualTableModule.getContentStore?(db, schemaName, tableName)`** (`vtab/module.ts`, after `getBackingHost`). Declared, not duck-typed, so the isolation package's policy record cannot compile until the member is classified. Synchronous and I/O-free by contract.
- **`Table.getContentStore()`** (`core/table-handle.ts`). The `@internal` constructor gained a fourth parameter, `db: Database` (type-only import), kept as a private field; `Database.getTable` is the only construction site and now passes `this`.
- **`ContentCorruptError`** (`common/errors.ts`): `StatusCode.CORRUPT`, `name = 'ContentCorruptError'`, carries `ref`. Placed before `MisuseError` with the other typed subclasses.
- **Isolation wrapper**: `getContentStore: 'mirrors'` in `WRAPPER_HOOK_POLICY` with its reason (content is stored and read outside transactions, so the per-connection overlay has nothing to stage), the field declared beside `getMappingAdvertisements`, and the forward assigned in `wireSchemaLifecycleForwards` only when the underlying has it.
- **Docs**: new satellite `docs/module-content-store.md` (Experimental), classified in `docs/.stability.json`, listed in `module-authoring.md`'s Topic documents table, with one Assignment row in `stability.md`; plus the three `module-capabilities.md` touch points (method-presence list, Surface inventory row, the blockquote's `mirrors` list), a new "Working with Large Content" section in `usage-types.md`, a `ContentCorruptError` bullet in `errors.md`, one sentence in `types.md`, and the README docs-index line.

**Not added here, deliberately**: there is no error class for "content is not on this machine". Its status code is a maintainer's decision (sibling blocked ticket `status-code-for-content-not-held-on-this-machine`), so `docs/module-content-store.md` § Current limitations names the state and no class.

## Validation run

| Command | Result |
| --- | --- |
| `yarn docs:check` | OK. Notices only, all pre-existing files: `module-authoring.md` 394 words from the cap, `types.md` 35, plus `invariants.md` / `materialized-views.md` / `optimizer-fd.md`. No failure. |
| `yarn build` | clean |
| `yarn typecheck` | clean (every workspace) |
| `yarn lint` | clean (`packages/quereus` eslint + `tsconfig.test.json` pass; every other package is the intentional no-op) |
| `yarn test` | exit 0 — 11,373 passing in `@quereus/quereus`, 484 in `@quereus/isolation`, 0 failing anywhere |

No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written. Run log: `tickets/.logs/content-store-contract-and-table-routing.test.log`.

## Tests added

All in `packages/quereus/test/content-store-contract.spec.ts` — 19 cases in three blocks. The rest of the diff is declarations, one forward and one getter, which the type checker and the existing `WRAPPER_HOOK_POLICY` parity test already cover.

| Test | What it pins |
| --- | --- |
| `content-store read range` › applies the defaults | `undefined` / `{}` → `{ offset: 0, length: undefined }`; a bare `offset` keeps `length` open; `length: 0` survives as `0` rather than being read as absent; `from` / `waitMs` do not leak into the range |
| `content-store read range` › refuses … (10 cases) | `MisuseError` for a negative, fractional, `NaN`, `Infinity` or past-safe-integer `offset`; a negative or fractional `length`; a negative or `NaN` `waitMs`; an unknown `from`. [D2] — every store checks here first, so two stores cannot differ on a bad argument |
| `content-store range clipping` › clips … (6 cases) | Over 8 bytes: a whole read, a range running past the end (`[4,8)`), an offset exactly at the end and past it (both `[8,8)`), `length: 0` (`[0,0)`); and `[0,0)` over empty content. [D3] [D4] |
| `content-reference type registration` › refuses a reference type that is not stored as TEXT | A BLOB-stored `contentReference` type is refused with a message naming the type, and nothing is registered under that name |
| `content-reference type registration` › accepts a TEXT reference type | The same definition with `PhysicalType.TEXT` registers and resolves |

Type names are prefixed `cs_` because the registry is process-wide and shared by the whole test process.

## Use cases to probe

- **A module with a store, end to end.** No in-tree module implements `getContentStore`, so `Table.getContentStore()` returning a *real* store is not exercised at runtime anywhere. A throwaway module returning a stub store, registered bare and then wrapped in `IsolationModule`, is the fastest way to see the routing work: the bare case through `db.getTable(undefined, 't')!.getContentStore()`, the wrapped case through the same call over an `IsolationModule({ underlying })`, and `undefined` from a plain `MemoryTableModule` table.
- **A store for one table and `undefined` for another** from the same module — allowed, and only inspection covers it.
- **A view, a lens table and a materialized view.** `db.getTable` returns `undefined` for each, so there is no handle and no store; the documented answer is to ask the stored table the reference was written to.
- **A handle kept past `drop table` or `db.close()`.** The handle is a snapshot (its class comment says so); what its store does then is the module's call. Not checked.
- **A store method called while the caller's own statement is executing** — the documented obligation is that neither `getContentStore` nor the store runs SQL on `db`. Inspection only.

## Known gaps, honestly

- **The store contract is documented, not enforced.** Every `[P*]` / `[S*]` / `[D*]` / `[L*]` / `[T1]` / `[U1]` guarantee in `docs/module-content-store.md` § What a store guarantees is normative prose with nothing checking it. That is the sibling ticket `content-store-conformance-suite`, which cites these bracketed codes — so if a reviewer renames or renumbers one, that ticket's failure messages go stale.
- **`clipContentRange` does not validate `size`.** It is pure arithmetic over an already-checked range, and the doc comment says so, but a store that passes a bogus `size` gets a silently nonsensical range rather than an error. Deliberate (the ticket specified the two helpers' contracts and asked for no size check); worth a second opinion.
- **`Table.getContentStore()` asks the module on every call**, as specified, and a module may return a new object each time. A host that calls it once per row of a loop therefore allocates per row. Fine as designed; if it ever matters the host caches the handle, not the engine.
- **A `Table` handle now holds the `Database`.** Previously it held only the schema, module name and module. A host that keeps a handle alive now also keeps a closed `Database` reachable. Small, and the schema reference was already comparable, but it is a real change in what the handle retains.
- **`Table`'s constructor signature changed** (fourth required parameter). It is `@internal` and `Database.getTable` is the only construction site in the repo, but `Table` is exported from `packages/quereus/src/index.ts`, so out-of-tree code calling `new Table(...)` breaks. Per `AGENTS.md` backwards compatibility is not a concern yet.
- **`types.md` is now 35 words from its 12,000-word cap** (the one added sentence cost 18). The next addition to that file has to go somewhere else.
- **`docs/module-content-store.md` is 3,735 words** against the ticket's 4,000-word target and the global 12,000 cap, so it has room — but it is the single home for a contract two sibling tickets will extend (the not-here error class, the conformance suite). Watch it on those.
- **Nothing refuses a reference column on a table with no store.** That is the sibling ticket `reference-column-refused-without-a-content-store`, still in `implement/`. Until it lands, a reference column can be declared where no store exists and every read of it will report content that is not here.
