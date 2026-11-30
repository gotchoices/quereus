description: When a statement deletes or updates many parent rows, the engine runs a separate child-table statement for every row and every cascading foreign key, so a 500-row delete with six such keys issues 3,000 of them. Run each key's cascade (delete, set null, set default) once per statement over all the affected parent keys instead.
prereq: dml-abandoned-statement-runs-end-of-statement-work, fk-prewalk-skip-when-no-restrict-reachable
architecture: docs/runtime-dml.md#batched-restrict
files:
  - packages/quereus/src/runtime/fk-statement-batch.ts (new: the per-statement key batches — restrict, moved here, and actions)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`createParentRestrictBatch` / `accumulateParentRestrictKeys` / `flushParentRestrictBatch` / `serializeKeyTuple` move out; `FkColumnMatch` helpers, `withFkCascadeReentry`, `executeSingleFKAction` SQL shapes are reused)
  - packages/quereus/src/planner/building/foreign-key-builder.ts (`getBatchableRestrictFks`: the restrict gate, model for the action gate)
  - packages/quereus/src/runtime/emit/dml-executor.ts (`runDelete` / `runUpdate` build the batch; `processDeleteRow` / `processUpdateRow` skip the per-row action and accumulate; `runWithStatementSavepoints` flushes)
  - packages/quereus/src/schema/fk-propagation.ts (from the prereq: `propagationReaches` for the UPDATE cycle rule)
  - packages/quereus/src/schema/table.ts (`tableDeclaresFailConflict`: model for a REPLACE twin)
  - packages/quereus/src/core/internal-statement-cache.ts (`run`, the busy-guard)
  - packages/quereus/test/performance-sentinels.spec.ts (`FK cascade bulk parent delete`)
  - packages/quereus/test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic (self-referencing cascade cases)
  - docs/runtime-dml.md (§ Per-row post-write pipeline, § Batched RESTRICT, new § Batched FK actions)
  - docs/sql-constraints.md (§ 7.6 FOREIGN KEY: statement-level action semantics)
difficulty: hard
----
# Run a statement's foreign-key actions once per key, not once per row

Reported by SiteCAD (`quereus-cascade-actions-make-a-large-delete-quadratic`). The prereq `fk-prewalk-skip-when-no-restrict-reachable` removes the per-row pre-walk reads when nothing can block; this ticket removes the per-row action statements. `fk-on-update-cascade-batch-mapping` follows and extends the batch to `on update cascade`.

A *propagating key* below is an inbound foreign key whose action for the operation is `cascade`, `set null` or `set default`.

## Measurements (baseline, 2026-11-30, memory module, built package)

Parent table with six propagating keys (one self-referencing, five to empty child tables), each child column indexed, 4,000 rows deleted 500 per statement in one transaction: 0.33–0.48 ms per row with `foreign_keys` on, 0.02–0.03 ms off; 48,000 internal statement executions (`_internalStatementCache.stats` hits + misses) = 4,000 rows × 6 keys × (pre-walk read + action). SiteCAD's prototype of both arms reached 0.023 ms per row on memory and 0.030 on isolation over memory (table in the plan ticket's history: `git log -- tickets/plan/fk-cascade-actions-batch-per-statement.md`).

## Decisions

**Statement-level action semantics.** A batched statement first applies every row it matched, then runs each propagating key's action once over the collected parent keys. This is the SQL standard's ordering (referential actions follow the statement's own row effects). The set of rows changed is the same as today. What changes, and is accepted:

- *Self-referencing DELETE credits every matched row.* Today a matched row that an earlier row's cascade already removed is found missing when the outer statement reaches it, so it is absent from `returning` and from the change count. Now the outer statement deletes and reports every row its `where` matched; the cascade removes the rest. Document in docs/sql-constraints.md § 7.6.
- *RESTRICT below a cascade becomes order-independent and can only be stricter.* When a RESTRICT key is reachable (so the prereq leaves the per-row pre-walk on), each row's pre-walk now sees child rows that an earlier row's cascade would by then have removed. Today's result in that situation depends on row order; now it rejects. It never accepts a write today's code rejects. Batching the pre-walk itself is parked as `feat-fk-batched-transitive-restrict-prewalk`.
- *A cascade failure always undoes the whole statement.* The flush runs under the statement savepoint, so a child's constraint error (including a `FailConflictError` from a child table that declares `on conflict fail`) rolls back every row. Today, on a parent table that declares FAIL (`statementAndRow` mode), a FAIL raised inside a per-row cascade kept the earlier parent rows. Put an accepted-tradeoff `NOTE:` at the flush call.
- *Order of observable effects.* Change tracking (`_recordDelete` / `_recordUpdate`), data-change events and row-time materialized-view maintenance for the child rows now come after all of the statement's own rows instead of interleaved with them. Each parent row's own maintenance already ran before its cascade, and still does, so a join view over parent and child sees the same deltas. Document the new order in § Per-row post-write pipeline.

**The action gate.** New `getBatchableFkActions(db, table, op, onConflict, lensRouted)` in `fk-statement-batch.ts` (runtime-only — there are no plan-time artifacts for actions, unlike RESTRICT). It returns the propagating keys to batch, an empty list when there are none, or `undefined` to keep today's per-row path for every action of the statement. All-or-nothing per statement, like the restrict gate. `undefined` when:

- `foreign_keys` is off;
- the write is lens-routed (the lens walker and divergent-key suppression stay per row — put a tripwire `NOTE:` at the gate: lens-routed bulk deletes keep per-row cost; batch `executeLensForeignKeyActions` the same way if that shows up);
- the statement's conflict resolution is not default/ABORT/ROLLBACK (parity with the restrict gate; UPDATE and DELETE have no `or` clause today — docs/sql.md §11 — so this only guards lowered or future shapes);
- **UPDATE only**: any inbound key's `onUpdate` is `cascade` (handled by `fk-on-update-cascade-batch-mapping`, which removes this clause);
- **UPDATE only**: the table declares `on conflict replace` on its primary key, a column, or a UNIQUE constraint (add `tableDeclaresReplaceConflict` beside `tableDeclaresFailConflict`). A REPLACE eviction runs its delete cascade per row immediately (`processEvictions`, the `replacedRow` arm), and two rows of one statement colliding could then interleave with the deferred update actions differently from today. DELETE never evicts;
- **UPDATE only**: `propagationReaches(sm, table, 'update', table)` — the table is reachable from itself through propagating keys (a self-referencing `on update set null`, or two tables referencing each other). The deferred action could rewrite a row the outer statement already wrote, where today the outer statement's write lands last. DELETE has no such conflict (a row the outer statement deleted is simply gone), so **DELETE batches self-referencing and cyclic keys** — required, since the reported case's costliest key references its own table.

Resolve each key's referenced columns with `resolveReferencedColumnsForEnforcement` at the gate. A malformed key (column-count mismatch) then raises even for a statement that matches no rows, as the restrict gate already does; accepted.

**Key collection — reuse, do not copy.** Move the restrict batch (`ParentRestrictBatch*`, `createParentRestrictBatch`, `accumulateParentRestrictKeys`, `flushParentRestrictBatch`, `serializeKeyTuple`, `RESTRICT_BATCH_CHUNK`) into `fk-statement-batch.ts`, and move the column-match helpers it needs (`FkColumnMatch`, `fkColumnMatch`, `physicalFkColumnMatches`, `fkMatchWhere`, `anyReferencedColumnChanged`; `referencedKeyValueChanged` stays exported) into a small shared module both files import. One accumulator serves both batches: per key, deduplicate OLD referenced-key tuples by `serializeKeyTuple`, skip tuples containing NULL (MATCH SIMPLE), and on UPDATE skip rows that change no referenced column. The action entry also carries its action.

**Flush.** `flushFkActionBatch(db, parentTable, op, batch)`:

- returns at once when `foreign_keys` is off (re-checked at flush time, as the restrict flush does);
- for each entry with keys, in the order `getReferencingForeignKeys` lists them, issues the same statement shapes `executeSingleFKAction` builds, with the per-row `where` replaced by the batched one: `delete from child where …`, `update child set fk = null … where …`, `update child set fk = (<default>) … where …`. The batched `where` is the restrict probe's: `<childOperand> in (?, …)` for a one-column key, an OR of `(a = ? and b = ?)` conjunctions for a composite key, the operand carrying `collate` when the key's collation differs from the child column's (`FkColumnMatch.childOperand`);
- **chunking and statement reuse**: split keys into chunks whose size is rounded up to a power of two (1, 2, 4, …, 512), padding a short chunk by repeating its last tuple (a repeated key in `in (…)` or the OR list changes nothing). This bounds each key's SQL shapes to ten, so run them through `db._internalStatementCache.run` — a workload of single-row statements then reuses compiled statements as it does today instead of compiling per statement. A self-referencing cascade re-enters the same SQL text while the outer level is still running; the cache's busy-guard gives that level a one-shot statement, one compile per level;
- wraps each statement in `withFkCascadeReentry`;
- calls `throwIfAborted(signal)` between chunks if a signal is reachable (otherwise the nested statements poll it).

Each nested statement is itself a multi-row DELETE/UPDATE and batches its own keys, so depth costs one statement per key per level, and a cycle (self-referencing tree) ends when a level matches no rows.

**Executor wiring.** In `runDelete` / `runUpdate`, beside the restrict batch: `const fkActionBatch = actionKeys?.length ? createFkActionBatch(...) : undefined` (per execution, never on the emit closure). In `processDeleteRow` / `processUpdateRow`, when `fkActionBatch` is set, skip `executeForeignKeyActionsAndLens` for the row (the gate guarantees there are no lens actions and, for UPDATE, no evictions or `replacedRow`) and accumulate after the row's own bookkeeping, at the same point the restrict accumulation sits ("only now, so a row a declared FAIL reverts leaves no key behind"). `runWithStatementSavepoints` gets the action flush beside `flushFkBatch`; order inside the end-of-statement block: restrict flush, then action flush, then deferred maintenance, then savepoint release. Maintenance last means a full-rebuild view over parent and child rebuilds once against the post-cascade state. With the prereq landed, the block also runs when the consumer stops reading early, and it already runs when a declared FAIL stops the loop, so kept rows get their cascades.

The upsert do-update arm in `runInsert`, `processEvictions` and the `replacedRow` arms keep calling `executeForeignKeyActionsAndLens` per row.

## Edge cases & interactions

- **Self-referencing DELETE** (`sr_tree` in `test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic`): deleting a node and one of its descendants in one statement returns both from `returning` and removes the whole subtree. **Test** (new case in that file): `delete from sr_tree where id in (2, 4) returning id` → `[{"id":2},{"id":4}]` (today: only 2), then the remaining ids.
- **`set null` / `set default` on a self-referencing key, DELETE**: rows the statement deleted are untouched by the flush (already gone); survivors referencing a deleted key are nulled / defaulted. Inspection.
- **`set default` whose default names a deleted key**: the child-side check fails at commit, as today. Inspection.
- **NOCASE / differing collation keys and composite keys**: covered by the existing `41.1-fk-collation-conflict.sqllogic` and composite-key cases, which now run on the batched path; they must pass unchanged.
- **Statement matches zero rows**: empty batch, no flush statements. Inspection.
- **More keys than one chunk**: the padding and power-of-two rounding. Covered by the sentinel below (use more than 512 parents).
- **Re-run prepared statement**: per-execution batch state, as the restrict batch. Existing test `batched path: prepared statement re-runs start with a fresh key batch` is the model; no new test.
- **Cascade failure** (child RESTRICT reached through the cascade, child CHECK on `set default`): the flush throws, the statement savepoint rolls back every row, the error is the nested statement's (names the constraint). Existing `update fa set id = 2` case in `41-fk-cascade-conflict-and-self-ref.sqllogic` covers the UPDATE side once the follow-up lands; for DELETE the existing transitive-RESTRICT tests cover it.
- **Streaming `returning` consumer**: sees every parent row before any cascade runs; a consumer that stops early still gets the cascades (prereq). Document beside the existing RESTRICT divergence note.
- **Deferred child-side checks** queued by the nested statements are evaluated at commit, after the flush. Inspection.
- **Restrict batch and action batch together**: cannot both be active today (the restrict gate requires every inbound key to be RESTRICT). Keep the flush order anyway; no combined-gate work here.
- **Sync apply path** (`_isFkRestrictSuppressed`): suppresses RESTRICT only; actions still run, batched. Inspection.

## Tests

- The self-referencing `returning` case above.
- Rewrite `test/performance-sentinels.spec.ts` → `FK cascade bulk parent delete`: assert that total internal statement executions (hits + misses) for the whole delete are a small constant independent of N (one per chunk per key per level), use N > 512 so chunking is exercised, keep the generous timing bound. This is the pin for "one statement per key per level".
- Optionally add a bench workload for the reported shape (six propagating keys, one self-referencing) in `packages/quereus/bench/workloads/mutation.mjs`, if the bench layout makes that a few lines; otherwise record the before/after numbers in the review handoff.

## TODO

- Create `fk-statement-batch.ts` and the shared column-match module; move the restrict batch there unchanged (fix imports in `dml-executor.ts`).
- Add `tableDeclaresReplaceConflict` in `schema/table.ts`.
- Add `getBatchableFkActions`, `createFkActionBatch`, accumulation (shared with restrict) and `flushFkActionBatch`.
- Wire `runDelete` / `runUpdate` / `processDeleteRow` / `processUpdateRow` / `runWithStatementSavepoints`.
- Add the sqllogic case; rewrite the sentinel; run `yarn workspace @quereus/quereus test`, `yarn workspace @quereus/quereus lint`, and `yarn test:store` once (cascades through the store module drain rather than stream).
- Re-measure the baseline script shape (described above) and record ms per row and statement count in the review handoff.
- Docs: new § Batched FK actions in docs/runtime-dml.md (gate, collection, flush, order, the accepted divergences); update § Per-row post-write pipeline (actions no longer always per row) and the internal-statement-cache paragraph (batched actions go through the cache with power-of-two shapes); docs/sql-constraints.md § 7.6 (statement-level action semantics, self-referencing DELETE `returning`).
