description: Metadata labels a user attached to an in-memory table after it was created used to vanish the moment anyone added, dropped or renamed a column, and the same defect broke foreign keys after a rename so that every insert into the referring table failed. The in-memory backend now refreshes its own copy of a table whenever the catalog announces a change, so those changes survive.
architecture: docs/module-authoring-schema-changes.md
files:
  - packages/quereus/src/vtab/memory/layer/schema-congruence.ts    # new — `firstLayerVisibleDifference`, the admission test for adoption
  - packages/quereus/src/vtab/memory/layer/manager.ts              # `adoptRegisteredSchema` + its two layer-walk helpers; reworded sibling-commit NOTE
  - packages/quereus/src/vtab/memory/layer/transaction.ts          # `adoptCatalogState`
  - packages/quereus/src/vtab/memory/layer/connection.ts           # `savepointLayers()`
  - packages/quereus/src/vtab/memory/module.ts                     # `ensureCatalogSubscription` / `onCatalogChange`, called from `create` and `connect`
  - packages/quereus/src/vtab/memory/table.ts                      # review: NOTE on the engine-facing `tableSchema` field lagging the manager's copy
  - packages/quereus/src/vtab/module.ts                            # `alterTable` doc comment
  - packages/quereus/src/schema/constraint-verification.ts         # declined-alternative NOTE reworded
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts # NOTE at the constraint-stripping temporary swap
  - packages/quereus/test/logic/41.21-alter-keeps-catalog-only-state.sqllogic  # 8 cases
  - packages/quereus/test/optimizer/statistics.spec.ts             # statistics survive ADD COLUMN, re-key on RENAME COLUMN
  - packages/quereus-isolation/test/alter-table-conformance.spec.ts # FK target survives through the wrapper
  - docs/module-authoring-schema-changes.md                        # § The registered record is the authority
  - docs/memory-table.md                                           # § Catalog-only writes are adopted, not rebuilt
  - docs/sql-alter.md, docs/optimizer-costing.md                    # both-backends wording
----

# A structural ALTER no longer reverts catalog-only state on the memory backend

## What landed

The commit is `ticket(implement): bug-alter-table-reverts-tags-written-after-create`, plus this review pass.

Between structural changes the engine writes some state straight into its catalog without calling the table's module: tags on a table, column, named constraint or index; a foreign key's target rewritten when the table or column it references is renamed; `ANALYZE` measurements; a derivation attached or detached. `MemoryTableModule.alterTable` answered every arm with `manager.tableSchema` — its own copy, which none of those writes touched — and the engine registers an `alterTable` answer verbatim. So the first `add column` / `drop column` / `rename` / `alter constraint` / `alter column` after any catalog-only write put the pre-write state back: tags set after `create table` went to null, tags removed came back, `analyze` was silently undone, and a renamed foreign-key target reverted to a table or column that no longer exists — after which every insert into the referring table failed, valid or not.

- `MemoryTableModule` subscribes once per `Database` (`ensureCatalogSubscription`, from `create` and `connect` — the instance the `Database` constructor registers never gets `onRegister`). On `table_modified` and the three `materialized_view_*` events it finds the manager in its own `tables` map, checks `manager.db === db`, reads the record **by name** from `db.schemaManager.getTable`, and calls `MemoryTableManager.adoptRegisteredSchema(record)`.
- Adoption is a pure pointer swap: `baseLayer.tableSchema`, `manager.tableSchema`, and `TransactionLayer.adoptCatalogState` on each reachable layer that still holds the previous object. It builds no index and moves no row. Deliberately not `adoptSchema`, which treats an `IndexSchema` object it does not already hold as re-keyed and would rebuild each layer's `MemoryIndex` over its parent's tree — row loss over a published committed head.
- The walk is wider than `openTransactionLayersOldestFirst` (committed chain, each known connection's read/pending chain, each savepoint stack) because a catalog-only write is not a DDL statement, and it is guarded on `layer.getSchema() === previous` so a legitimately stale layer is not laundered past `commitTransaction`'s two identity checks.
- Adoption accepts only a record whose layer-visible shape matches the manager's (`firstLayerVisibleDifference`): table and schema name, each column's name / `logicalType` / collation, the primary-key definition, each declared index's key shape / uniqueness / partial predicate, and the UNIQUE constraints' names / columns / `derivedFromIndex` / predicate. An incongruent record is declined with a `logger.warn` and the table keeps its pre-adoption behaviour.
- Docs: new `docs/module-authoring-schema-changes.md` § The registered record is the authority (the rule, the list of catalog-only writes, both bundled modules as subscribers, read-by-name); new `docs/memory-table.md` § Catalog-only writes are adopted, not rebuilt; corrected both-backends wording in `docs/sql-alter.md` and `docs/optimizer-costing.md`.
- Filed by the implement pass: `tickets/backlog/bug-imported-index-vanishes-on-the-next-alter.md` (`repro: verified`) — `SchemaManager.importIndex` registers an index without calling the module's `createIndex`, so the next ALTER drops it; untouched by this ticket either way. The drafted invariant entry is parked in `tickets/blocked/invariant-register-outgrows-word-cap.md` (`docs/invariants.md` is 14 words from the 12,000-word cap).

## Review findings

**Checked**

- Read the implement diff first, then the code around it: `BaseLayer` / `TransactionLayer` / `MemoryIndex` / `utils/primary-key.ts` field reads, `commitTransaction`'s two schema-identity checks, `MemoryTableConnection`'s savepoint stack, `SchemaChangeNotifier` (dispatch, `verify`, the swallow-and-log trap), `Schema.addTable` / `finalizeCreatedTableSchema`, `refreshMaintainedTable` / `reshapeBackingInPlace`, `rewriteTableForColumnRename`, `assertCatalogMatchesModule`, and the store module's `ensureSchemaSubscription` / `onEngineSchemaChange` for comparison.
- Independently audited the congruence list against every schema field the memory vtab actually reads (`grep` over `tableSchema.<field>` in `vtab/memory/`): the fields it omits are read only by the `alterTable` arms that build the answer — which is exactly the state adoption exists to bring current — or by engine-side code. Nothing a layer reads is missing, and nothing a layer ignores is compared.
- Ran a probe over ten ALTER arms (`add column`, `drop column`, `alter column set collate`, `set data type`, `rename column`, `add` / `drop` / `rename constraint`, `rename to`, `drop index`) on a table carrying a plain index, a partial index, a unique index, a CHECK, a UNIQUE and a foreign key, with a tag written immediately before each arm: every arm kept the tag, and the decline path never fired (`DEBUG=*warn*`). That is the matrix the handoff claimed by inspection.
- Ran the documented statistics trap from `docs/optimizer-costing.md` (ANALYZE → `drop column d` → `add column d`): the re-added column comes back with no measurements. Reading the record by name rather than from the event payload is what buys this — the payload is the unpruned copy, and caching it is the mistake the store module's own history records.
- Lint, typecheck and `docs:check` clean; full suites green (below).

**Correctness — no defects found**

- The identity guard cuts correctly in both directions: `previous` *is* the manager's current schema, so any layer holding it is by definition not stale, and any layer not holding it is one of the layers `commitTransaction` must keep refusing.
- The `connection.pendingTransactionLayer ?? connection.readLayer` walk is complete even though it looks like it drops a chain: `ensureTransactionLayer` parents a pending layer on `connection.readLayer`, so the read view is always an ancestor. `savepointLayers()` likewise covers `entry.readSnapshot`, which is either null or `entry.readLayer`.
- Adoption keeps `adoptSchema`'s index-identity discriminator honest rather than breaking it: a later `create index` in the same transaction compares the new `IndexSchema` against the layer's *adopted* schema, so a carried-over index is still recognised as unchanged. Leaving the layers behind would have made that comparison rebuild every index.
- Assigning `baseLayer.tableSchema` directly instead of calling `updateSchema` is sound (congruence fixes the primary-key functions it would re-derive) and matches the existing idiom at `renameTable`.
- Writing `baseLayer.tableSchema` outside the SchemaChange latch is sound for a pointer swap: no structure is rebuilt and no row moves.
- `table_added` is correctly ignored — the registered record differs from the manager's copy only in object identity, since `finalizeCreatedTableSchema` re-stamps the `vtab*` fields the module was already handed and the statistics prune is a no-op at create.
- The rename-propagation interaction holds: the memory module rewrites its own copy's partial-index predicates inside its own hook (`renameColumnInIndexPredicates`), so the text comparison in `firstLayerVisibleDifference` matches the rewritten record rather than declining it. The sentence the implement pass added to `debt-catalog-aliases-caller-ast.md` survives that check.
- The two `as … | undefined` casts in `primaryKeyDifference` were weighed and left: they keep a runtime defence that `createPrimaryKeyFunctions` already applies to the same non-optional field (with an emphatic comment that absent and empty differ), and TypeScript rejects the comparison without them.

**Fixed in this pass (minor)**

- `module.ts`: `catalogSubscriptions` stored a per-`Database` unsubscribe handle that nothing ever called, while its own doc comment explained why no teardown is needed. Now a `WeakSet<Database>`, with the reason the listener needs no teardown stated as a property of its reachability rather than as a kept-but-unused handle.
- `module.ts`: `onCatalogChange` listed four events with no account of the two table-record events it leaves out, which reads as an oversight next to the store module (which does subscribe to `materialized_view_refreshed`). Added the reason for each: `table_added` announces a record identical field-for-field to the manager's copy, and a refresh mutates the derivation in place on the record it was given — its reshape arm re-registers through this module's own `alterTable` calls and announces the result as `table_modified`, which adoption already handles.

**Tripwires (recorded, not ticketed)**

- `MemoryTable.tableSchema` — the engine-facing field, refreshed only at that class's own ALTER sites — now lags the manager's copy after an adoption. Harmless: its only readers are the comparator / PK-index helpers in `table.ts` and `assertCatalogMatchesModule`, whose row-layout compare is a strict subset of the congruence list. `NOTE:` at `MemoryTable.getSchema`, naming the condition that would end that (anything reading tags, statistics or the derivation off the field).

**Evidence appended to an existing ticket**

- `tickets/backlog/debt-oversized-source-files.md` already claims both files this ticket grew. Re-measured with `wc -l` on 2026-12-11 and recorded there: `vtab/memory/layer/manager.ts` 3,589 → 4,074, `vtab/memory/module.ts` 1,433 → 1,579. Both sections note that this ticket's growth landed on the side each section's proposed split keeps, and that the shape comparison went into its own 167-line file rather than into `manager.ts`.

**Tests — nothing cut, nothing added**

- The eight sqllogic cases each pin a distinct arm of the contract, and two of them (case 4's read-by-name, case 5's pointer swap) were verified by the implementer to fail against the naive alternatives. Case 6's rolled-back-tag assertion documents non-transactional DDL and is commented as `feat-transactional-ddl-native-backends`'s to change — kept, because it is a true statement about today's behaviour at the place a reader will meet it. The two specs cover state with no SQL surface (statistics) and the wrapper composition. No test restates the implementation or verifies a mock, so none was cut; every contract I probed by hand was already pinned or is argued above, so none was added.

**No tickets filed, no blockers**

- Nothing met the filing bar: no finding here serves a current-release anchor as a class-level invariant, and the one latent defect in this area (the import path) was already filed by the implement pass. The invariant this ticket establishes is drafted and parked against the `docs/invariants.md` word cap, which is its own blocked ticket.
- Nothing is blocked: the specification is explicit after this ticket's own doc edits, and no dependency outside this repo is involved.

## Validation

All from `C:\Projects\quereus`, after the review edits.

```
yarn lint                                       # clean (repo-wide fan-out)
yarn typecheck                                  # clean (repo-wide fan-out)
node scripts/check-docs.mjs                     # Docs OK (5 unratcheted docs noted as near the cap; none touched here)
yarn workspace @quereus/quereus test            # 11348 passing, 23 pending, 0 failing
yarn workspace @quereus/quereus test:store --grep "41.21-alter-keeps-catalog-only-state"   # 1 passing
yarn build                                      # clean
yarn workspace @quereus/isolation run test      # 484 passing
```

No pre-existing failures surfaced in these runs, so nothing was written to `tickets/.pre-existing-error.md`. (The implement pass saw one `fuzz.spec.ts` determinism violation matching the `in-flight` entry in `tickets/.pre-existing-known.md`; it did not recur here — the seed is random per run.)
