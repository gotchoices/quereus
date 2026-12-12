description: A table column can be declared to hold references to large content kept outside the row, and the engine now refuses that declaration on a table whose storage has nowhere to keep the content, naming the column and the storage module at fault.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/schema/content-reference-gate.ts          # NEW: the whole check (one exported function + the column shape it reads)
  - packages/quereus/src/schema/manager.ts                         # createTable: the call, with the other pre-create guards (l.3282)
  - packages/quereus/src/runtime/emit/alter-table.ts               # runAddColumn (l.783), runAlterColumn set-data-type (l.1662), runDropMaintained (l.2388)
  - packages/quereus/src/vtab/module.ts                            # one sentence in the getContentStore doc comment
  - packages/quereus/test/content-reference-column-gate.spec.ts    # NEW: six tests, two fixture modules defined in the file
  - docs/module-content-store.md                                   # new section "Where a reference column may be declared"
  - docs/module-capabilities.md                                    # getContentStore inventory row names the refusal
difficulty: medium
----

# A reference column is refused where there is no content store

## What landed

A column whose type is marked `contentReference` holds a short text reference to content the storage module keeps outside the row. Before this change, such a column could be declared on a table whose module has no `getContentStore` — the table accepted references to content nobody could store or read, and the row and its content drifted apart with nothing to notice.

`packages/quereus/src/schema/content-reference-gate.ts` is the entire check: one exported function, `assertContentStoreForReferenceColumns(module, moduleName, schemaName, tableName, columns, operation)`. It returns when `typeof module.getContentStore === 'function'`, returns when no column in `columns` has `logicalType.contentReference === true`, and otherwise throws `QuereusError` with `StatusCode.UNSUPPORTED`:

```
Cannot create table 'Attachment': column 'Content' of table 'main.Attachment' has type 'gate_ref',
which references content kept outside the row, and module 'storeless' provides no content store
```

Four call sites, each placed before the first thing its statement changes:

- `SchemaManager.createTable` (`manager.ts:3282`), beside the duplicate-UNIQUE and persistability guards, skipped when `stmt.maintained` is set.
- `runAddColumn` (`alter-table.ts:783`), after `module.alterTable` is found present. The new column's `inferType(columnDef.dataType)` was inlined in the default fold; it is now the named constant `newColumnLogicalType`, used by both.
- the `setDataType` block of `runAlterColumn` (`alter-table.ts:1662`), after the collation and default checks. The **new** type is what is checked, so retyping away from a reference type always passes.
- `runDropMaintained` (`alter-table.ts:2388`), before `assertDetachKeepsNotNullTrue` and the detach — the moment a derived table becomes ordinary and user-writable. Without it, `create materialized view … ; alter table … drop maintained` was a way around the rule.

Two deliberate non-checks, both documented at their sites and in `docs/module-content-store.md § Where a reference column may be declared`:

- **Catalog import** (`importCatalog` → `importTable`) is not checked, following the rule the neighbouring create-time guards state: a catalog written before a guard existed must still open. Two legitimate histories reach it — the module that owns the type added `contentReference` in a later release, or the type name was unregistered when the table was created and registered later. Such a table opens, reads and writes as before, and `Table.getContentStore()` answers `undefined` for it.
- **Derived tables** (materialized views, `create table … maintained as select …`, and the engine's own reshape of a derived table when its query changes) are not checked. Their rows are computed from source tables that *were* checked, a user cannot write to them, and checking them would forbid a materialized view over a reference column unless the view's own module could keep content.

The check never **calls** `getContentStore` — at `create table` the table does not exist yet. A module that keeps content for only some of its tables therefore passes the engine's gate and refuses the others from its own `create` / `alterTable`.

## Use cases to test, validate and exercise

Each of these is reachable from SQL with no fixture beyond a module that omits `getContentStore`:

- `create table Attachment (Id integer primary key, Content <reftype>) using <storeless>` → `UNSUPPORTED`, and no table registered afterwards.
- The same `create table` on a module **with** a store → succeeds, and the column behaves as ordinary text everywhere: as a primary key, under a `unique` constraint, as a secondary-index key, and as a `where … = ?` equality. `db.getTable(…)!.getContentStore()` returns the module's store object.
- `alter table T add column Content <reftype> null` on a storeless table → `UNSUPPORTED`, column list unchanged. On a table with a store → succeeds.
- `alter table T alter column Note set data type <reftype>` on a storeless table → `UNSUPPORTED`, the column still typed as before. The inverse (a reference column retyped to `text`) should pass — **not covered by a test**; see Gaps.
- Reopen: establish a storeless table with a plain `text` column, then `importCatalog` the same DDL with that column typed as the reference type → resolves, the column carries `contentReference`, the table inserts and selects, `getContentStore()` is `undefined`, and a *new* `add column <reftype>` on it is still refused.
- `create materialized view V using <storeless> as select Id, Content from Src` (where `Src` has a store) → succeeds, and `V`'s column carries `contentReference`. `create table C (…) using <storeless> maintained as select …` → succeeds. `alter table C drop maintained` → `UNSUPPORTED`, and `C` is still maintained.

## Tests added

One spec, `packages/quereus/test/content-reference-column-gate.spec.ts`, six tests. It registers one reference type under the process-wide name `gate_ref` and two fixture modules, `storeless` and `withstore`. Both are plain objects forwarding a **fixed, named list** of an inner `MemoryTableModule`'s members (not a subclass, not a spread) — the memory module is expected to gain a content store of its own (`content-store-for-memory-tables`), and a fixed list stays without one. `withstore` adds `getContentStore: () => STUB_STORE`, a stub whose three methods throw, so a test that reached the store would fail loudly; none does.

| Test | What it verifies |
| --- | --- |
| refuses CREATE TABLE and leaves no table behind | the `createTable` site; the refusal precedes `module.create`, so the catalog is clean |
| treats a reference column as ordinary text when the module has a store | the gate passes with a store, and a reference column keys, indexes and compares as text; also the only end-to-end check that `Database.getTable` routes to the module's store |
| refuses ADD COLUMN without a store and changes nothing | the `runAddColumn` site, the unchanged column list, and that the same statement succeeds on a module with a store |
| refuses SET DATA TYPE without a store and leaves the column typed as it was | the `runAlterColumn` set-data-type site |
| still opens a stored catalog whose column became a reference column | the import path is **not** checked, the reopened table reads and writes, its store is `undefined`, and a new declaration on it still is checked |
| allows a derived table over a reference column but refuses DROP MAINTAINED | a materialized view and a maintained table over a reference column are not refused (and the view's column really does carry the flag — otherwise the test would be vacuous), and the detach is refused |

No test was added for the gate function in isolation, for the four call sites' wiring, or for the isolation wrapper's mirroring of `getContentStore` — the first two are covered by the SQL-level tests above, and the wrapper's mirroring is already pinned by `packages/quereus-isolation/test/hook-parity.spec.ts`.

**Verified the tests bite.** With the gate's first line replaced by an unconditional `return`, all five refusal-bearing tests fail at their own `expected a refusal` assertion — so each refusal observed is this gate's, not some pre-existing error, and the reopened-catalog test fails only at its final `add column` arm (its import arm passed, confirming import is genuinely unchecked).

## Known gaps and things worth an adversarial look

- **Retyping *away* from a reference type has no test.** The code path is the same call with the new type, and the function returns early when no column carries the flag, so the behaviour follows from the SET DATA TYPE test by construction — but nothing pins it. Judge whether that is worth a test or whether it is the wiring the testing bar excludes.
- **Four by-inspection claims, not exercised by a test.** Each is argued in the implement ticket and at the code site, none is covered: (a) the isolation wrapper over a storeless module is refused, because presence is read by value and not with `in` — the wrapper declares each mirrored hook as a class field the build emits as an own property valued `undefined`; (b) the wrapper's private per-connection tables bypass `SchemaManager.createTable` entirely, so they are not checked; (c) `alter primary key`'s shadow-table rebuild on a reopened table with a reference column and no store fails at the replacement table's `create table` statement, before any row is copied, leaving the original untouched; (d) a generated column of a reference type IS checked (it is a stored column), while a `with context (…)` variable is not (it is not stored).
- **`requireVtabModule(tableSchema)` is now called twice in `runAlterColumn`** — once in the new gate call inside the `setDataType` block, once at the existing `const module = …` below it. Cheap and side-effect-free (it throws only for a logical table, which cannot reach here), but a reviewer may prefer hoisting.
- **The error message prints `logicalType.name` as the type was registered**, so its letter case follows the registration, not the DDL text. The tests match on the column and module names and the status code, never on the type name's case.
- **`docs/invariants.md` was deliberately left alone.** The register is 14 words from its 12000-word cap; how it grows is the open ticket `invariant-register-outgrows-word-cap`.

## Validation run

`yarn docs:check` — clean (five docs reported as near the word cap, all pre-existing; the new section lands in `module-content-store.md`, which is not among them). `yarn build` — clean. `yarn lint` — clean (eslint plus the test-file `tsc` pass over `packages/quereus`). `yarn test` — see the note in the handoff conversation; the new spec passes on its own (6/6) and the two entries in `tickets/.pre-existing-known.md` (the join-reordering fuzz determinism failure, in-flight as `bug-join-reordering-permutes-select-star-columns`, and the already-fixed store-mode hook timeout) are the only known-unrelated failures to expect.
