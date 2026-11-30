----
description: When a statement deletes or updates many parent rows, the engine runs two child-table statements per row for every cascading foreign key (one to look for a row that would block the change, one to apply the cascade), so a 500-row delete with six such keys issues 6,000 of them. Both should run once per key per statement, and the first should not run at all when nothing in the schema can block.
architecture: docs/runtime-dml.md#batched-restrict
files:
  - packages/quereus/src/runtime/foreign-key-actions.ts (`executeForeignKeyActions` / `executeSingleFKAction`: one action statement per parent row per key; `assertTransitiveRestrictsForParentMutation`: one child read per parent row per key; `createParentRestrictBatch` / `accumulateParentRestrictKeys` / `flushParentRestrictBatch`: the existing per-statement batching to model this on)
  - packages/quereus/src/planner/building/foreign-key-builder.ts (`getBatchableRestrictFks`: the gate that decides today whether a statement batches its restrict checks; it returns "not batchable" as soon as one inbound key cascades)
  - packages/quereus/src/runtime/emit/dml-executor.ts (`processDeleteRow` / `processUpdateRow` / `processEvictions`: the per-row calls; `runWithStatementSavepoints`: where the end-of-statement flush runs)
  - packages/quereus/src/core/database.ts (`_createSavepointBroadcast`: the savepoint each nested statement takes)
  - docs/runtime-dml.md (§ Per-row post-write pipeline and internal evictions; § Batched RESTRICT)
----

# Run a statement's foreign-key work per key, not per row

Reported by SiteCAD (its ticket `quereus-cascade-actions-make-a-large-delete-quadratic`), measured there against quereus 5.5.0; the cited code is unchanged at 5.7.1 and the measurements were reproduced at 5.7.1 (below). Two siblings came out of the same report: `isolation-non-primary-merge-reads-use-an-overlay-index` and `isolation-declared-unique-check-scans-committed-table`. This ticket alone fixes the reported delete; the siblings fix costs in the isolation layer that this workload happened to expose.

## What happens

A foreign key whose `on delete` / `on update` action is `cascade`, `set null` or `set default` is called a *cascading key* here. For each parent row a DELETE or UPDATE touches, and for each cascading key that references the table, the executor does two things:

- **Before the row is written, a child read.** `assertTransitiveRestrictsForParentMutation` runs `select * from child where fk = ?` and recurses into every child row it finds. Its only purpose is to find a `restrict` key somewhere down the chain of cascades that would block the write; it changes nothing. It runs on every row of every statement whose table has at least one cascading inbound key, whether or not any `restrict` key exists in the schema. This ticket calls it the *pre-walk*.
- **After the row is written, an action statement.** `executeSingleFKAction` runs `delete from child where fk = ?` or `update child set fk = … where fk = ?` as a nested statement. Each nested statement takes its own statement savepoint, which is announced to every open connection.

So a statement that touches R parent rows of a table with K cascading keys runs R × K child reads and R × K nested statements, however the caller shapes its own statements. Restrict checks on tables with *no* cascading key are already batched to one probe per key at the end of the statement (docs/runtime-dml.md § Batched RESTRICT); a single cascading key turns that off for the whole table.

## Measurements

**Consumer's.** Standalone, memory module without isolation: a parent table with six cascading keys (one self-referencing, five to empty child tables), each referencing column indexed, N rows deleted in one transaction. About 0.17 ms per deleted row with `foreign_keys` on against 0.03 ms with it off; the same whether rows are deleted one or 500 per statement. In the full application (isolation over a store, 10,000 rows deleted in 20 statements of 500) the statements took 63.1 s with `foreign_keys` on and 2.8 s off; savepoint announcements were 7.6 s of a 74 s profile.

**Reproduced at 5.7.1.** Same schema, 4,000 rows deleted 500 per statement, single runs, wall-clock, ms per deleted row. The variants are runtime patches over the built packages, not code changes: "skip the pre-walk" makes the pre-walk's child read return nothing; "batch the actions" suppresses the per-row action statements and runs one `delete from child where fk in (…500 keys…)` per key after each statement; "skip nested savepoints" makes the nested statements' savepoints no-ops.

| Variant | memory | isolation over memory | isolation over LevelDB |
|---|---|---|---|
| Today | 0.155 | 1.79 | 2.59 |
| Skip the pre-walk | 0.110 | 0.93 | 1.36 |
| Batch the actions | 0.085 | 0.88 | 1.45 |
| Batch the actions and skip the pre-walk | 0.023 | 0.030 | 0.19 |
| Skip nested savepoints | 0.144 | 1.76 | 2.55 |
| `foreign_keys` off | 0.03 | 0.04 | 0.017 |

Per deleted row today: 6 action statements and 6 pre-walk reads. On memory the action statements are about 0.085 ms of the row and the pre-walk about 0.05 ms. Under isolation each of the two reads of the self-referencing table re-reads every row the transaction has already changed, which is what makes the time grow with N there (the first sibling ticket); removing both reads removes that growth without touching the isolation layer.

What the table shows: either half alone gets about half the gain; both together reach the `foreign_keys` off time on memory and on isolation over memory. Over a store about 0.17 ms per row remains; the likely cause is the child lookups themselves (six index seeks per parent key), which was not measured separately.

Limits of these numbers: the child tables were empty and no self-referencing child rows existed, so they measure cost, not behaviour; none of the cases under *To settle* below was exercised.

## The change

**1. Do not run the pre-walk when nothing can block.** Whether any `restrict` key is reachable from a table through its cascading keys is a property of the schema, not of the row. When none is reachable, and the write is not routed through a lens view (a lens-routed write adds a logical restrict check inside the pre-walk), skip the pre-walk for the whole statement. This changes no result. The reported schema has no `restrict` key at all, so this arm alone removes half its cost.

**2. Run each cascading key's action once per statement.** At the end of the statement, for each cascading key, run one nested statement over all the parent keys the statement collected: `delete from child where fk in (…)`, the matching `update child set fk = null / default …`, and for `on update cascade` an update that maps each old key to its new one. This is the shape restrict checks already take; reuse its key collection (deduplication, skipping keys that contain NULL, skipping UPDATE rows that leave the referenced columns unchanged, the explicit `collate` when the key's collation differs from the child column's) rather than writing a second copy. Keep the per-row path for whatever cannot be batched, as restrict does.

**3. Self-referencing keys are in scope.** The reported table's expensive key references its own table. The existing restrict batching excludes self-referencing keys; if this change did the same, the reported case would keep one nested statement and one pre-walk read per row on exactly the key that costs most.

Not proposed: removing the nested statements' savepoints on their own. They were at most 9% of the row time with 6 tables open in the transaction and 10–20% with 31, and they disappear as a side effect of batching.

## To settle in the plan

- **What the outer statement reports for a self-referencing key.** Today a row that an earlier row's cascade already removed is found missing when the outer statement reaches it, so it is absent from `returning` and from the change count. With the cascade deferred to the end of the statement, the outer statement deletes and reports every row it matched. The set of rows deleted is the same either way (the matched rows plus everything that cascades from them); which statement is credited changes. Decide which is right and document it.
- **`restrict` keys in the chain.** When arm 1 does not apply, the pre-walk still runs per row, before each write. With actions deferred it will see child rows that an earlier row's cascade would by then have removed, so it can only become stricter, never looser. Decide whether that is acceptable, whether the pre-walk should be batched too, or whether a table with a reachable `restrict` key keeps today's per-row path entirely.
- **`on update cascade` with many rows.** `set null` and `set default` need only the old keys. `cascade` on UPDATE needs each old key paired with its new one, which `fk in (…)` cannot express; it needs a join against the collected pairs or one statement per distinct new key. A statement that re-keys several rows so that one row's new key is another's old key (`update p set id = id + 1`) gives different child results applied row by row than applied as one mapping; the single mapping is the correct one, and it is a behaviour change to name.
- **Cascades of cascades.** A batched action's own deletes trigger the next level; that level's statement is itself multi-row, so it batches too. Confirm depth costs one nested statement per key per level, and that a cycle still ends when no rows remain.
- **Order against other per-row work.** Triggers, change subscriptions, data-change events, materialized-view maintenance and the rows evicted by a `replace` conflict currently see each cascade immediately after its parent row (docs/runtime-dml.md § Per-row post-write pipeline). Between a parent row's write and the end of the statement its children are now orphans. Decide whether anything observes that; if something does, keep it per row or document the new order.
- **Statements that keep earlier rows on failure.** `or fail`, `or ignore` and `or replace` have per-row outcomes; the restrict batching excludes them for that reason. Decide the same question here.
- **Errors.** A cascade that fails (a child's own restrict or check constraint) must still fail the whole statement and roll all of it back, and the error should still name the constraint.
- **Lens-routed keys** (`executeLensForeignKeyActions`): batch them the same way, or leave them per row.
- **Rows evicted by a `replace` conflict** (`processEvictions`) run the same delete work per evicted row; in or out of scope.

## TODO

- Reproduce the per-row cost above and record the baseline.
- Settle the cases above; write the implement ticket(s) with the batchability rule and an `## Edge cases & interactions` section. Arm 1 is independent of the rest and can be its own implement ticket.
- Put the batching in its own module: `foreign-key-actions.ts` is 1,188 lines and `dml-executor.ts` 1,832 (`wc -l`).
- Target: a multi-row statement costs one nested statement per cascading key per level, no pre-walk reads when no `restrict` key is reachable, and per-row time with `foreign_keys` on close to the `foreign_keys` off time when the child tables are empty (0.023 against 0.03 ms in the prototype on memory).
- Update docs/runtime-dml.md (both sections above) to describe the batched actions and the skipped pre-walk.
