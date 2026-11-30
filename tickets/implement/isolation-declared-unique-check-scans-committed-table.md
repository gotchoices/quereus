description: Under the isolation layer, a write to a table whose uniqueness rule is written in the table definition reads the whole stored table to look for a duplicate. Let the isolation layer ask the storage backend which of its own indexes enforces the rule and look the duplicate up there, so each write costs the same at any table size; and skip the duplicate check entirely when an update changes none of the rule's columns.
architecture: docs/design-isolation-layer.md#non-pk-unique-conflict-checkmergeduniqueconstraints
files:
  - packages/quereus/src/vtab/table.ts (`VirtualTable`: declare the new optional `getUniqueConstraintIndex`, beside `getIndexComparator`)
  - packages/quereus/src/vtab/capabilities.ts (`IsolationCapableTable`: same declaration, same place)
  - packages/quereus/src/vtab/memory/table.ts (`MemoryTable`: implement it, next to `getIndexComparator`)
  - packages/quereus/src/vtab/memory/layer/manager.ts (`findIndexForConstraint` with `allowMvCovering = false`, `getImplicitCoveringStructure`, `ensureUniqueConstraintIndexes`)
  - packages/quereus/src/vtab/memory/layer/scan-plan.ts (`resolveIndexSchema`: exact, case-sensitive name match) and scan-layer.ts (~line 468: an unknown secondary name raises INTERNAL)
  - packages/quereus-store/src/common/store-table-constraints.ts (`findIndexForUniqueConstraint`, `indexSeekHonorsEnforcementCollation`)
  - packages/quereus-store/src/common/store-table-scan.ts (`resolveIndexFromIdxStr`: resolve against `materializedSchema`, not `tableSchema`)
  - packages/quereus-store/src/common/implicit-unique-index.ts (`withImplicitUniqueIndexes`, `findReusableIndexForUnique`; read only)
  - packages/quereus-isolation/src/isolated-table.ts (`canSeekForConstraint`; `findUnderlyingUniqueConflict`; the `update` case's "Insert new overlay row (shadows underlying)" branch, ~line 1460; `getUnderlyingRow`; `uniqueColumnsChanged`)
  - packages/quereus-isolation/src/filter-info.ts (`makeSecondaryIndexEqSeekFilter`: unchanged; takes the index the module returns)
  - packages/quereus-isolation/test/isolation-layer.spec.ts (`CountingMemoryModule` row-count test, ~line 7245)
  - packages/quereus-store/test/isolated-store.spec.ts and packages/quereus-store/src/testing/kv-counting-store.ts (`CountingKVStore`, `createCountingProvider`)
  - docs/design-isolation-layer.md (§ Non-PK UNIQUE Conflict, "When Phase 2 may seek", "Every overlay write arm runs this check", § Trade-offs)
----

# Isolation: find a committed duplicate through the backend's own index for a declared uniqueness rule

## Background

When a row is written through the isolation layer, `checkMergedUniqueConstraints` checks each non-primary-key uniqueness rule against two places: the transaction's staged rows (the *overlay*, Phase 1, `findOverlayUniqueConflict`) and the committed rows in the backend table (Phase 2, `findUnderlyingUniqueConflict`). Phase 2 asks the committed table for the matching rows by an index seek only when `canSeekForConstraint` names an index, and today it names one only for a rule created with `create unique index` (`uc.derivedFromIndex`). A rule written in the table definition (`u integer unique`, table-level `unique (a, b)`) has no entry in the schema the isolation layer sees on the store, so Phase 2 reads every committed row and, for each, looks its primary key up in the overlay.

Both built-in backends do keep an index for such a rule, but privately:

- **Memory** builds a hidden `_uc_<cols>` index (or the rule's own name) in `ensureUniqueConstraintIndexes`, or reuses a same-column, unfiltered, collation-matching user index. It lives in the memory table's `tableSchema.indexes` and memory resolves a seek on it. Memory matches a seek's index name exactly and case-sensitively, and raises `INTERNAL` ("Secondary index '…' not found") for a name it does not have.
- **The store** builds the same hidden index in `withImplicitUniqueIndexes`, kept only in `materializedSchema`, never in the engine-facing `tableSchema`; or reuses a user index under the same rule (`findReusableIndexForUnique`). Its own uniqueness check already picks the right one (`findIndexForUniqueConstraint`, guarded by `indexSeekHonorsEnforcementCollation`). But its read path resolves a seek's index name against `tableSchema` only (`resolveIndexFromIdxStr`), so a seek naming the hidden index silently becomes a full scan filtered by the requested values.

Baseline, reproduced on this tree (isolation over memory, `T (id integer primary key, g integer, u integer unique, v text)`, C committed rows, 100 single-row inserts in one transaction, ms per insert): C = 500: 1.7; 2,000: 8.8; 8,000: 32.0. The same rule as `create unique index`: 0.19 / 0.34 / 0.22. No uniqueness rule: 0.11 / 0.23 / 0.16. The ticket that measured this also found the store at 2.8 / 10–14 / 39–51 ms, and that a prototype seeking the hidden name gave memory a flat 0.12 ms and the store only a halving (the store fell back to a filtered full scan).

## Design

### The question goes to the backend: `getUniqueConstraintIndex`

Add one optional method to `VirtualTable` (and to `IsolationCapableTable` in `capabilities.ts`), beside `getIndexComparator`, which is the existing precedent for an isolation-only hook that a module answers from its own private index set:

```ts
/**
 * The secondary index this table maintains that enforces `uc`, for the isolation layer's
 * committed-side duplicate check — or undefined when there is none it can vouch for.
 *
 * A returned index must satisfy all of:
 *  - its key columns are exactly `uc.columns` (any order; the seek binds each by column);
 *  - it holds an entry for every stored row inside `uc`'s scope (an unfiltered index, or
 *    one filtered by `uc`'s own predicate);
 *  - an equality seek on it returns every stored row equal to the probe under the
 *    collation `uc` is enforced under (`uniqueEnforcementCollations`);
 *  - `query()` resolves its `name` when a FilterInfo names it in `idx=<name>(…)`, even if
 *    the name is absent from the engine-facing `tableSchema.indexes`.
 *
 * The method's presence is the capability: a module without it gets today's full scan.
 */
getUniqueConstraintIndex?(uc: UniqueConstraintSchema): TableIndexSchema | undefined;
```

Rejected alternatives, recorded so a reviewer does not re-raise them:

- *The isolation layer derives the hidden name itself (`implicitIndexNameForColumns`) and seeks it* — the prototype. Rejected because the isolation layer cannot know which structure actually enforces the rule: both backends may reuse a user index instead, and memory makes that decision only when the table is created (backlog `debt-memory-unique-index-reuse-after-create-index`), so the two backends can disagree for the same schema. Memory also raises on a name it lacks, and a third-party module's reaction to an unknown name is undefined.
- *Put the hidden index in the engine-facing schema.* Rejected: it is deliberately hidden from the planner, `schema()`, the catalog and `DROP INDEX` (`implicitCoveringIndexExposure`, the `quereus.expose_implicit_index` tag), and changing that touches every one of those surfaces for one internal caller.
- *A module call that returns the matching rows* ("find rows with these values in these columns"). Rejected as a larger API for the same result: the seek machinery, its read-your-own-writes handling and its superset contract already exist; the module only has to say which index.

### Memory implementation

`MemoryTable.getUniqueConstraintIndex(uc)` delegates to a new public manager method that resolves through the existing private `findIndexForConstraint(this.currentCommittedLayer, uc, /* allowMvCovering */ false)`:

- `allowMvCovering = false` is required: a row-time covering materialized view is another table and cannot be seeked through this table's `query()`.
- Map the returned `memory-index` to the `IndexSchema` entry in `this.tableSchema.indexes` with the **exact** same name (`MemoryIndex.name`). Return undefined if there is no such entry or the result is not a `memory-index`. Returning the schema entry, with its exact-case name, is what keeps memory's case-sensitive resolver from raising.
- `findIndexForConstraint` already resolves the rule's own structure by name, falls back to a same-column, unfiltered, collation-matching index, and declines anything else — exactly the contract above. Do not add a second resolver.

### Store implementation

- `getUniqueConstraintIndex(uc)` returns `findIndexForUniqueConstraint(uc)` (make it reachable from the public method; it is private on `StoreTableConstraints`). It already reads `materializedSchema`, prefers the rule's own hidden index over a refused user index, handles a partial rule by predicate identity, and applies `indexSeekHonorsEnforcementCollation`.
- `resolveIndexFromIdxStr` resolves against `this.materializedSchema.indexes` instead of `this.tableSchema.indexes`. The materialized list is the engine-facing list plus the hidden indexes, and `withImplicitUniqueIndexes` never adds a name already present, so every name the planner can emit resolves to the same index as before. This one change also lets `scanMultiSeek` and `getIndexComparator` (which already reads the materialized schema) agree on the name set. Check every other `this.tableSchema.indexes` / `tableSchema?.indexes` read in `store-table-scan.ts` and `store-module-access-plan.ts`: the access planner must keep reading the engine-facing list (the planner must not choose a hidden index for a user query), while anything resolving a name it was *handed* reads the materialized list.

### Isolation layer

`canSeekForConstraint(uc)`:

- `uc.derivedFromIndex` set → unchanged (look it up in `this.tableSchema.indexes`).
- Otherwise → `this.underlyingTable.getUniqueConstraintIndex?.(uc)`; undefined → null (full scan).
- Either way, run the existing per-column collation test on the result. The module already promises the collation property; the test is kept because it is cheap and it is what refuses a collation-blind type (`json`, temporal) declared with a non-BINARY collation, whose key bytes are BINARY on a key-encoding backend.
- Pass the returned index to `makeSecondaryIndexEqSeekFilter` unchanged. Its `collation` per column is already the column's declared collation for the hidden index and a matching one for a reused index.

`findUnderlyingUniqueConflict` keeps the per-row `rowMatchesUniqueConstraint` (the seek is a request; a module may return a superset) and the per-candidate overlay lookup; that lookup now runs only for the rows the seek returns.

Update the `canSeekForConstraint` doc comment: drop "a table-level `unique(a, b)` still falls back to the full scan … nothing to name", and say the non-derived arm asks the module.

### Skip the check for an update of a committed row that changes no constrained column

The `update` case's branch for a row with no overlay entry ("Insert new overlay row (shadows underlying)") runs the full merged check on every row, even when no constrained column changed, while the branch for an already-staged row is gated on `uniqueColumnsChanged`. Gate this branch the same way, for the same-primary-key case only:

```
if (!pkChanged) {
    const committed = await this.getUnderlyingRow(targetPK);
    skip the merged check when committed exists and !this.uniqueColumnsChanged(committed, coercedValues!)
}
```

A primary-key-changing update keeps the full check (the row moves to a new key). When the committed row is not found, run the full check.

Why it is sound: a committed row with no overlay entry is in the merged view with exactly its committed values, so leaving every constrained column (and every column a partial rule's predicate reads) unchanged cannot add a duplicate the merged view does not already have. This is the same argument the staged-row branch and the store's own write path (`store-table.ts`, `pkChanged || uniqueColumnsChanged(oldRow, coerced)`) already rely on. It costs one primary-key point lookup and saves, per rule, a Phase 1 overlay scan and a Phase 2 lookup; for a bulk update of a non-constrained column in one transaction it removes a cost that grows with the number of rows already staged.

Accepted consequence, to be recorded as a `NOTE:` at the gate: under read-your-own-writes (not snapshot isolation) another connection can commit a value between statements that collides with a row this transaction staged earlier; an ungated update of an unrelated row would happen to report that collision, the gated one does not. The collision reaches commit either way, so the gate does not create it; it only stops an unrelated update from noticing it. Same `NOTE:` style as the existing same-key gate.

Update the "Every overlay write arm runs this check" paragraph in docs/design-isolation-layer.md: the same-key update of a committed-only row is now gated too, and say why.

## Edge cases & interactions

- **A module without the method** (third-party, or a host overlay module) → full scan, unchanged. Verified by the memory negative control below.
- **Memory's case-sensitive name match.** The method must return the schema entry's own name, never a re-derived or lowercased one. By inspection; the memory row-count test exercises it with a mixed-case column name (e.g. `Email`), so `_uc_Email` must resolve.
- **A named rule** (`constraint u_email unique (email)`): the hidden index takes the rule's name on both backends. Covered by the backends' resolvers; by inspection.
- **A rule that reuses a user index** (a full, collation-matching `create index` on the same columns existed when the rule was declared): the backend returns the user index. On memory after a later `create index` (the backlog reuse gap), memory still holds and returns its own `_uc_*`; either index is a correct answer. By inspection.
- **A user index on the same columns with a different collation** than the column's declared one: must not be returned (it would miss duplicates). Store: `findIndexForUniqueConstraint` prefers the rule's own index and the collation guard refuses the other. Memory: `findIndexForConstraint` resolves by name first and its fallback checks collations. By inspection, plus the isolation layer's own per-column test.
- **Partial rule** (a `where` condition): the hidden index carries the same predicate and holds only in-scope rows; Phase 2 still evaluates the predicate per candidate. On the store, a stale `uc` object (schema changed since the isolation layer last read it) fails the predicate identity match and gets a full scan — correct, slower. By inspection.
- **NULL in a constrained column:** `checkMergedUniqueConstraints` skips the rule before any seek. Unchanged.
- **Multi-column rule:** `makeSecondaryIndexEqSeekFilter` binds each index key column by column index, so column order inside the index does not matter. Covered by the store test using a table-level `unique (a, b)`.
- **Collation-blind types** (`json`, `date`, `timespan`, …) with a non-BINARY declared collation: the isolation layer's per-column test refuses the seek → full scan. A semantic-ordering probe the store cannot encode faithfully (`semanticProbeIsKeyFaithful`) makes the store's own read fall back to its filtered scan — correct, slower. By inspection.
- **Stale schema after `alter table`** (column renamed, rule added or dropped mid-transaction): both backends resolve from their current schema; a `uc` whose columns no longer match any index yields undefined → full scan. A name that existed when the isolation layer asked but was dropped before `query()` cannot happen inside one `update()` call. By inspection.
- **Store `resolveIndexFromIdxStr` widening:** must not change which index any planner-produced plan scans. Covered by the existing store suite (`yarn test:store` and the store package tests); no new test.
- **The update gate:** a same-key update of a committed-only row changing only a non-constrained column skips the check; changing a constrained column, changing a column a partial rule's predicate reads, changing the primary key, and updating a staged or tombstoned row all keep their current behaviour. Existing isolation UNIQUE tests cover the "changed" arms; add one test that a bulk update of a non-constrained column over committed rows still rejects nothing and that an update moving `u` onto a committed value is still rejected (if an existing test already pins the latter, reuse it).
- **REPLACE / IGNORE** under the gate: a skipped check resolves nothing, exactly as the staged-row gate. By inspection.

## Tests

Two row-count tests, one per backend; everything else is covered by the existing suites (`yarn test`, and `yarn test:store` for the store arm of the logic tests).

- **Memory** — extend the existing `CountingMemoryModule` test in `isolation-layer.spec.ts`. Its current negative control (a table-level `unique(email)`, "nothing to name in a seek") flips to a seek under this change: turn it into a positive arm (column-level `Email text unique` over 100 committed rows, insert of a fresh value yields at most 5 rows), and add a new negative control: a second counting module whose proxy returns `undefined` for `getUniqueConstraintIndex` (a module without the hook) must still full-scan (yields at least 100). Also assert a duplicate of a committed value is still rejected through the seek arm.
- **Store** — in `isolated-store.spec.ts` (or a new store spec beside it), using `createCountingProvider` / `CountingKVStore` from `src/testing/kv-counting-store.ts`: a store table under the isolation module with ~200 committed rows; count entries iterated from the table's data store during one constrained insert. Arms: `u integer unique` (declared), table-level `unique (a, b)`, and `create unique index` (index-derived — the case backlog `debt-iso-store-unique-seek-rowcount` asked for, which this test absorbs; that backlog ticket is deleted). Each must stay well below the row count. Assert also that a duplicate of a committed value is rejected. Pick the counter that falls if the seek silently degrades to a data-store scan, and check it does by temporarily reverting the `resolveIndexFromIdxStr` change once while writing the test.

## TODO

Phase 1 — backend hook
- Declare `getUniqueConstraintIndex?` on `VirtualTable` (table.ts) and `IsolationCapableTable` (capabilities.ts), with the contract above.
- Memory: public manager method over `findIndexForConstraint(committed layer, uc, false)` returning the exact-name `IndexSchema`; `MemoryTable.getUniqueConstraintIndex` delegates.
- Store: expose `findIndexForUniqueConstraint` through `getUniqueConstraintIndex`; switch `resolveIndexFromIdxStr` to `materializedSchema`; audit other name-resolving reads of `tableSchema.indexes` in the store scan path (planner-side reads stay engine-facing).

Phase 2 — isolation
- `canSeekForConstraint`: non-derived arm asks the module; keep the per-column collation test for both arms; update its doc comment.
- Same-key update of a committed-only row: gate the merged check on `uniqueColumnsChanged` against the committed row, with the accepted-consequence `NOTE:`.

Phase 3 — tests and docs
- Memory row-count test changes and new negative control; store row-count test (three arms); one gate test.
- docs/design-isolation-layer.md: § Non-PK UNIQUE Conflict (Phase 2 bullet), "When Phase 2 may seek", "Every overlay write arm runs this check" (gate), § Trade-offs (declared rules now seek on the built-in backends; full scan remains for modules without the hook and for collation-blind columns under a non-BINARY collation).
- Run `yarn build`, `yarn test`, the store package tests, and `yarn test:store`. Optionally re-run the timing from Background (ms per insert should be flat in C on both backends) and record the numbers in the review handoff.
