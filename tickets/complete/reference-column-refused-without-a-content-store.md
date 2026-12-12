description: A table column can be declared to hold references to large content kept outside the row, and the engine now refuses that declaration on a table whose storage has nowhere to keep the content, naming the column and the storage module at fault.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/schema/content-reference-gate.ts          # the whole check: one exported function, one column shape
  - packages/quereus/src/schema/manager.ts                         # createTable: the call, beside the other pre-create guards
  - packages/quereus/src/runtime/emit/alter-table.ts               # runAddColumn, runAlterColumn set-data-type, runDropMaintained
  - packages/quereus/src/vtab/module.ts                            # getContentStore doc comment
  - packages/quereus/src/types/logical-type.ts                     # the contentReference flag's doc comment names its one reader
  - packages/quereus/test/content-reference-column-gate.spec.ts    # six tests, two fixture modules defined in the file
  - docs/module-content-store.md                                   # § Where a reference column may be declared
  - docs/module-capabilities.md                                    # getContentStore inventory row names the refusal
  - docs/usage-types.md                                            # § Working with Large Content says the declaration is refused
----

# A reference column is refused where there is no content store

## What landed

A column whose type is marked `contentReference` holds a short text reference to content the storage module keeps outside the row. Such a column can now be declared only on a table whose module has `getContentStore`; otherwise the table would accept references to content nobody keeps, and the row and its content would drift apart with nothing to notice.

`packages/quereus/src/schema/content-reference-gate.ts` is the entire check: one exported function, `assertContentStoreForReferenceColumns(table, columns, operation)`. It returns when no column in `columns` carries `logicalType.contentReference`, returns when `typeof requireVtabModule(table).getContentStore === 'function'`, and otherwise throws `QuereusError` with `StatusCode.UNSUPPORTED`:

```
Cannot create table 'Attachment': column 'Content' of table 'main.Attachment' has type 'gate_ref',
which references content kept outside the row, and module 'storeless' provides no content store
```

Four call sites, each placed before the first thing its statement changes: `SchemaManager.createTable` (skipped when `stmt.maintained` is set), `runAddColumn`, the `setDataType` block of `runAlterColumn` (the **new** type is what is checked, so retyping away from a reference type always passes), and `runDropMaintained` — the moment a derived table becomes ordinary and user-writable, without which `create materialized view … ; alter table … drop maintained` was a way around the rule.

Two deliberate non-checks, documented at their sites and in `docs/module-content-store.md § Where a reference column may be declared`: **catalog import**, so a catalog written before the type carried the flag still opens (such a table reads and writes as before and its `getContentStore()` answers `undefined`), and **derived tables**, whose rows are computed from source tables that were themselves checked and which no user can write to.

The check never **calls** `getContentStore` — at `create table` the table does not exist yet. A module that keeps content for only some of its tables therefore passes the engine's gate and refuses the others from its own `create` / `alterTable`.

## Review findings

Read the implement-stage diff (`ticket(implement): reference-column-refused-without-a-content-store`) before its handoff summary, then the four call sites and their neighbours, the type registry, the isolation wrapper's mirroring, and every doc that mentions reference columns. Exercised the engine directly with a throwaway spec (since deleted) to settle the handoff's by-inspection claims rather than trusting them.

**Checked, nothing found.** Completeness of the four sites against every other way a user-writable table can come to hold a reference column: `declare schema` / `apply` reaches the catalog only through generated `create table` / `alter table` SQL, so it inherits the gate; `add column` and `alter column` are already refused on a maintained table by the structural-ALTER guard above them, so the create-time skip for derived tables has no ALTER-shaped counterpart to contradict; `buildLogicalTableSchema` is the only other table-schema builder and never reaches `createTable`, so resolving the module inside the gate cannot throw for a lens's logical table. The two early returns are both exercised. Error paths leave nothing behind: a refusal precedes `module.create` and `module.alterTable` everywhere, confirmed by the tests' after-state assertions. The gate allocates nothing, so there is no cleanup to get wrong; its cost is one `Array.find` over a column list.

**Four by-inspection claims from the handoff, verified rather than taken on trust.** (a) the isolation wrapper over a storeless module is refused — `isolation-module.ts:375` assigns `getContentStore` only when the underlying has it, and the gate reads presence by value, so the wrapper's `undefined`-valued own property is correctly read as absent. (b) the wrapper's private per-connection tables bypass `SchemaManager.createTable` and are unchecked — they shadow a checked user table, so nothing new can be declared through them. (c) `alter primary key`'s shadow rebuild is refused on a reopened storeless table holding a reference column — reproduced with a module that declines the in-place re-key: the refusal lands on the shadow's `create table`, is relabelled onto the user's table (`reportedOnUserTable`), and leaves the original table, its key and its rows intact with no shadow behind. The claim holds **only** on modules that take the rebuild; with the memory module the in-place re-key succeeds and nothing is refused, so the handoff stated it more broadly than it is true. (d) a generated column of a reference type is refused and a `with context` variable of one is not — both reproduced.

**Found and fixed in this pass.**

- *The gate's signature invited a transposition it could not detect.* Six positional parameters, of which `moduleName`, `schemaName` and `tableName` are three same-typed strings always derived from the one table whose module was also being passed — and three of the four sites spelled out `requireVtabModule(x), x.vtabModuleName, x.schemaName, x.name` verbatim. Now `(table, columns, operation)`: the table supplies the module and the names, so no caller can pair one table's module with another's name, and the duplicate `requireVtabModule(tableSchema)` inside `runAlterColumn`'s set-data-type block (flagged by the implementer as hoistable) goes with it. The two early returns were reordered — reference column first, module second — so the common case resolves no module and the gate stays harmless on a schema that carries none.
- *The `contentReference` flag's doc comment claimed nothing in execution reads it.* False since this ticket: the DDL arms in `runtime/emit/alter-table.ts` do. It now names its one reader.
- *The user-facing doc never mentioned the refusal.* `docs/usage-types.md § Working with Large Content` said only that reference columns "need" a module with a store; a reader got no hint that the declaration errors. It now names the four statements and what they report.
- *The docs' reopened-catalog paragraph glossed the engine's own re-declarations.* It said new declarations on such a table are checked "like any other", which is true but hides the one consequence a user would meet: the `alter primary key` rebuild above. Added, with what it leaves behind.

**Recorded as a tripwire, not a ticket.** `drop maintained` is a one-way door for exactly one table: an ordinary table whose reference column arrived through the unchecked import path, then made derived by `alter table … set maintained`, is now refused the detach that would merely restore the state it was already in. Reproduced on a reopened memory-backed table. Refusing is the safe direction, the state is reachable only through that legacy history, and the remedy if it ever matters (record on the derivation that the table was ordinary before the attach) is cheap but unjustified today — so a `NOTE:` at the `runDropMaintained` site carries the reasoning and the fix.

**Considered and left alone.** The `docs/module-content-store.md` example names `memory` as the module with no store: accurate today, and that document's § Current limitations is already on `content-store-for-memory-tables`'s files list, which is where it will stop being accurate. `alter-table.ts` (3,059 lines) and `manager.ts` (3,999) are both already arms of `debt-oversized-source-files`; this change adds ~20 net lines to the first and ~1 to the second, so there is nothing new to file. `docs/invariants.md` stays untouched — it has 14 words of headroom under its 12,000-word cap (confirmed by `yarn docs:check`), which is the subject of the open ticket `invariant-register-outgrows-word-cap`.

**Tests: no change, and no new test.** The six tests the implementer wrote each pin one branch of the documented rule (three refusals, the pass path, the unchecked import path, the unchecked derived path) and none restates the implementation or verifies a mock — the stub store's methods throw, and no test reaches them. The one gap the handoff flagged, retyping *away* from a reference type, is the gate's own "no reference column" early return reached with a different type; it is exercised by every other test in the file that creates a plain table, and I confirmed the statement succeeds by running it. Pinning it again would buy a second test of one `Array.find`.

## Validation run

`yarn workspace @quereus/quereus run lint` (eslint + the test-file `tsc` pass) — clean. `yarn build` — clean. `yarn docs:check` — clean (five documents reported near the word cap, all pre-existing). `yarn test` — clean, exit 0 in 13m2s: 11,379 engine tests plus every other workspace, zero failures, including the new spec's six. Neither entry in `tickets/.pre-existing-known.md` surfaced this run.
