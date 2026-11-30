description: When a statement deletes or updates many parent rows, the engine used to run a separate child-table statement for every row and every cascading foreign key. Each key's cascade (delete, set null, set default) now runs once per statement over all the affected parent keys.
prereq: dml-abandoned-statement-runs-end-of-statement-work, fk-prewalk-skip-when-no-restrict-reachable
architecture: docs/runtime-dml.md#batched-fk-actions
files:
  - packages/quereus/src/runtime/fk-statement-batch.ts (new: restrict batch moved here; `getBatchableFkActions`, `createFkActionBatch`, shared `accumulateFkBatchKeys`, `flushFkActionBatch`, power-of-two chunking; review: `actionKeysPerStatement`)
  - packages/quereus/src/vtab/memory/module.ts (review: prefix `NOTE:` marked tripped)
  - packages/quereus/src/runtime/fk-column-match.ts (new: `FkColumnMatch` helpers, `referencedKeyValueChanged`, `anyReferencedColumnChanged`, moved out of foreign-key-actions.ts)
  - packages/quereus/src/runtime/foreign-key-actions.ts (restrict batch and column-match helpers removed; `withFkCascadeReentry` exported; new `fkChildWriteHead` shared by per-row and batched actions)
  - packages/quereus/src/runtime/emit/dml-executor.ts (`StatementFkBatches`, `createStatementFkBatches`; `processDeleteRow` / `processUpdateRow` skip per-row actions and accumulate; flush order in `runWithStatementSavepoints`)
  - packages/quereus/src/planner/building/foreign-key-builder.ts (`conflictAdmitsStatementEndFkWork`, shared by both gates)
  - packages/quereus/src/schema/table.ts (`tableDeclaresReplaceConflict`, `anyDeclaresConflict`)
  - packages/quereus/src/runtime/row-constraints.ts (import path only)
  - packages/quereus/src/core/internal-statement-cache.ts (tripwire NOTE at the cap)
  - packages/quereus/test/performance-sentinels.spec.ts (`FK cascade bulk parent delete` rewritten)
  - packages/quereus/test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic (self-referencing `returning` case)
  - docs/runtime-dml.md (new § Batched FK actions; § Per-row post-write pipeline, statement cache, atomicity and § Batched RESTRICT updated), docs/sql-constraints.md (§ 7.6 statement-level action semantics), docs/runtime.md (index lines)
----
# Run a statement's foreign-key actions once per key, not once per row

Reported by SiteCAD (`quereus-cascade-actions-make-a-large-delete-quadratic`). A *propagating key* is an inbound foreign key whose action for the operation is `cascade`, `set null` or `set default`. Follow-up `fk-on-update-cascade-batch-mapping` (already in implement/, prereq on this) extends the batch to `on update cascade`.

## What changed

- **Gate** `getBatchableFkActions(db, table, op, onConflict, lensRouted)` in `fk-statement-batch.ts` (runtime only). Returns the propagating keys to batch, `[]` when none, or `undefined` to keep every action of the statement per row. `undefined` for: `foreign_keys` off; lens-routed write (tripwire `NOTE:` at the gate); conflict resolution other than default/ABORT/ROLLBACK (shared predicate `conflictAdmitsStatementEndFkWork`, now also used by the RESTRICT gate); and for UPDATE only — any `on update cascade` inbound key, a table declaring `on conflict replace` (`tableDeclaresReplaceConflict`), or `propagationReaches(sm, table, 'update', table)`. The two UPDATE-only schema checks run only when there is at least one propagating key. DELETE batches self-referencing and cyclic keys. Referenced columns resolve at the gate, so a malformed key raises even when no row matches (accepted, as the RESTRICT gate already does).
- **Collection**: the RESTRICT batch moved to `fk-statement-batch.ts`; one accumulator (`accumulateFkBatchKeys`, formerly `accumulateParentRestrictKeys`) serves both batches. The action batch accumulates from the stored NEW row (`storedRow`), as the per-row action did; the RESTRICT batch keeps using `newRow`, unchanged.
- **Flush** `flushFkActionBatch(db, parentTable, op, batch, signal)`: re-checks `foreign_keys`; per key in `getReferencingForeignKeys` order, issues `fkChildWriteHead(...) WHERE <batched match>` (same `DELETE FROM` / `UPDATE … SET fk = NULL` / `SET fk = (<default>)` text as the per-row path, now factored into `fkChildWriteHead`), chunks of ≤512 keys padded to a power of two by repeating the last key, through `db._internalStatementCache.run`, each in `withFkCascadeReentry`, `throwIfAborted(signal)` before each chunk. The statement's `ctx.signal` is also passed to the child statements (the per-row path passed none, so a user abort now reaches cascade children too).
- **Executor**: `createStatementFkBatches(ctx, op)` builds both batches per execution and one flush closure (RESTRICT, then actions); `runWithStatementSavepoints` runs it before deferred maintenance and savepoint release (param renamed `flushFkBatches`). Accepted-tradeoff `NOTE:` (cascaded FAIL undoes every row) sits at the action flush call. Upsert `do update` arm, `processEvictions`, `replacedRow` arms, MV maintenance and external-change ingestion stay per row.

## Measurements (memory module, built package, this machine)

Reported shape: parent with six propagating keys (self-referencing cascade + five indexed children: three cascade, two set null), 4,000 rows deleted 500 per statement in one transaction. Internal statements = cache hits + misses + busy fallbacks.

| | ms/row, `foreign_keys` on | internal statements | ms/row, off |
|---|---|---|---|
| before (HEAD with both prereqs landed) | 1.22–1.72 | 24,000 | 0.013–0.016 |
| after | 0.057–0.071 | 48 (8 statements × 6 keys) | 0.008–0.010 |
| after, self-referencing `pid` column also indexed | 0.019–0.030 | 48 | 0.008–0.011 |

The remaining gap in row 2 is the self-referencing key's child statement scanning the unindexed parent column; with it indexed the cost matches SiteCAD's prototype (0.023 ms/row). The "before" absolute numbers are slower than the plan ticket's baseline (0.33–0.48) on this machine; the statement count is the reliable comparison. No bench workload added: `bench/workloads/mutation.mjs` is a counters-and-gate harness with reference results, more than a few lines to extend.

## Tests

- `test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic` § 8 (new case): `delete from sr_tree where id in (2, 4) returning id` returns `[{"id":2},{"id":4}]` (per row it returned only 2) and leaves ids 1, 3, 6 — pins the self-referencing statement-level semantics.
- `test/performance-sentinels.spec.ts` → `FK cascade bulk parent delete` (rewritten): N = 600 parents, asserts total internal statement executions (hits + misses + busy fallbacks) equal `ceil(N / 512)` = 2 — pins "one statement per chunk per key", exercises chunking and padding. Generous timing bound kept.
- Runs: `yarn workspace @quereus/quereus test` 11,204 passing; `yarn workspace @quereus/quereus lint` clean; `yarn test:store` 11,197 passing (its 15 `TransactionCoordinator … committed out from under it` warnings appear in earlier store logs too, e.g. `tickets/.logs/deferred-row-checks.store.log`); `yarn docs:check` OK.

Ad-hoc probes (scratch script, not committed) confirmed: self-referencing `set null` DELETE nulls survivors only; composite key update set null / delete cascade over 650–700 keys = 2 statements per key (superseded in review: composite keys now go one per statement); NOCASE parent key cascades `'ALICE'`/`'Bob'` children; 100 single-row DELETEs = 1 compile + 99 hits; set-default hitting a child CHECK rolls back every parent row; declared-FAIL parent keeps rows before the failing one and their set-null cascades run; zero-row statement issues nothing; `on update cascade` and self-referencing `on update set null` UPDATEs stay per row; early-stopping `returning` consumer still cascades the processed rows; two tables cascading into each other terminate.

## Review focus / known gaps

- **Accepted divergences** (documented in docs/runtime-dml.md § Batched FK actions and sql-constraints.md § 7.6): self-referencing DELETE credits every matched row; per-row RESTRICT pre-walk below a cascade now sees pre-cascade state (stricter, order-independent); cascade failure undoes the whole statement even on a declared-FAIL parent; child rows' tracking/events/row-time maintenance come after all parent rows — and a parent's own auto-event now precedes its children's events (per row the cascade ran before the parent's event). Check that no consumer depends on child-before-parent event order; no test did.
- **Cache pressure**: up to ten shapes per propagating key vs the 64-entry cap. Tripwire `NOTE:` at `DEFAULT_CACHE_CAP`; evictions only cost recompiles.
- **Busy fallbacks**: a self-referencing cascade re-entering the same SQL text compiles a one-shot statement per level (by design of the cache). Deep trees whose levels share a chunk size pay one compile per level.
- **`tableDeclaresReplaceConflict` is conservative**: a column's `not null on conflict replace` also trips it (the column carries one action for both NOT NULL and PK), keeping such tables' UPDATEs per row. Documented at the function.
- **No unit test for the gate's UPDATE refusals** (REPLACE, cycle, `on update cascade`): they are exercised by existing suites (`41-*` sections 3, 4, 9 stay on the per-row path) and the probes above, but nothing pins *which* path an UPDATE took. A reviewer may judge a gate-level spec worth its cost.
- Restrict flush left as it was (plain `prepare`, 500-key chunks), apart from sharing the batched `where` builder (`batchedKeyMatch`).

## Review checklist

- Gate refusals match the ticket and docs; DELETE self-reference admitted.
- Flush order RESTRICT → actions → deferred maintenance → savepoint release, including the kept-rows (declared FAIL) and abandoned-consumer paths.
- `processDeleteRow` / `processUpdateRow` skip only the main-path action call, not the `replacedRow` / eviction calls.
- Docs read correctly for a newcomer (§ 7.6 user-facing list).

## Review findings

Read the diff of `ticket(implement): fk-cascade-actions-batch-per-statement` first, then the handoff. Checked: gate refusals against the docs (DELETE self-reference admitted; UPDATE refusals for `on update cascade`, REPLACE, cycles; lens-routed refused, and `executeForeignKeyActionsAndLens` fires lens actions only when lens-routed, so skipping the whole call drops nothing); flush order RESTRICT → actions → deferred maintenance → savepoint release, including the kept-rows (declared FAIL) and abandoned-consumer paths in `runWithStatementSavepoints`; that `processDeleteRow` / `processUpdateRow` skip only the main-path action call; accumulation from `storedRow` after the row's own bookkeeping; set-default / set-null / RESTRICT-below-cascade orderings against the per-row path by case analysis (the per-row pre-walk still catches every reachable RESTRICT, so "never accepts what per-row rejects" holds); docs runtime-dml.md, sql-constraints.md § 7.6, runtime.md.

**Major, fixed in this pass — composite keys regressed ~20× against the per-row path.** The batched `where` for a composite key is an OR of `(a = ? and b = ?)` terms; the planner serves it with a full scan of the child testing every term per row. Measured (memory module, built package): child of 40,000 rows indexed on `(a, b)`, `delete from p where a < 1000`: 20,220 ms batched vs ~900 ms for 1,000 single-row deletes. Fix: `actionKeysPerStatement` in `fk-statement-batch.ts` sends a composite key's keys one per statement (the per-row statement shape, which seeks), keeping statement-level semantics: now 255 ms. One-column keys keep 512-key chunks. Docs (runtime-dml.md § Batched FK actions) updated. No new test: the defect is a cost, and a timing sentinel that separates the two shapes needs a child table large enough to make the suite slower; the measurement is recorded here and in the docs.

**Major, filed — planner gaps behind the batch.** (1) A one-column `in (…)` on a child column indexed only as the leading column of a composite index scans (memory module's existing prefix `NOTE:`, now tripped): 1,747 ms batched vs 798 ms for single-row deletes on 40,000 children. (2) The OR-of-conjunctions form above; the RESTRICT batch still uses it for composite keys (a win on unindexed children, a loss on indexed ones — pre-existing since the RESTRICT batch). Filed as `plan/fk-batch-multi-key-match-seeks` (class fix in the planner, both arms); `NOTE:`s at `batchedKeyMatch` and in `MemoryTableModule.evaluateIndexAccess` point to it. Appended the chunking change to `implement/fk-on-update-cascade-batch-mapping`, whose design assumed wide composite chunks.

**Minor / hygiene.** `fkChildWriteHead` quotes names with bare `"…"` rather than `quoteIdentifier` (a table name containing `"` would break the SQL) — moved verbatim from the per-row path, pre-existing, left as is. File sizes fine (`fk-statement-batch.ts` ~370 lines, `fk-column-match.ts` 120). Comments say why, not what.

**Tests.** Kept both implementer tests: the sqllogic case pins the self-referencing `returning` semantics (a documented user-visible change), the sentinel pins one statement per 512-key chunk. No gate-level spec for UPDATE refusals added: existing `41-*` sections exercise those paths for correctness, and which path ran is not user-visible except through cost. Ran `yarn workspace @quereus/quereus test` (11,204 passing, 23 pending), `yarn workspace @quereus/quereus lint` (clean), `yarn docs:check` (OK). `yarn test:store` not re-run: the review change alters only chunk size for composite keys, emitting the SQL shape the per-row path already used on store.

**Tripwires / accepted tradeoffs.** Implementer's `NOTE:`s (cache cap, lens-routed per row, cascaded FAIL undoes the statement) reviewed and kept. No other conditional concerns found. Event order (parent auto-event before its children's) — not checked beyond the test suite, which passes; a consumer that relies on child-before-parent event order would see the change.
