description: When a cascading delete or update could be blocked by a "restrict" foreign key further down the chain, the engine still searches the child tables once per parent row before writing it. Do that search once per statement over all the parent keys, as the cascades themselves will be.
prereq: fk-cascade-actions-batch-per-statement
architecture: docs/runtime-dml.md#batched-restrict
files:
  - packages/quereus/src/runtime/foreign-key-actions.ts (`assertTransitiveRestrictsForParentMutation`: the per-row pre-walk)
  - packages/quereus/src/runtime/fk-statement-batch.ts (created by the prereq: the per-statement key batches and flush)
  - packages/quereus/src/planner/building/foreign-key-builder.ts (`getBatchableRestrictFks`: refuses any table with a propagating inbound key)
  - packages/quereus/src/schema/fk-propagation.ts (`restrictReachable`)
tradeoffs: Only schemas with a RESTRICT key somewhere below a cascade pay the per-row cost, the reported workload has none, and a batched walk needs care for backends that resolve child rows through the parent's current value.
----
# Batch the transitive RESTRICT pre-walk per statement

After `fk-prewalk-skip-when-no-restrict-reachable` and `fk-cascade-actions-batch-per-statement`, a multi-row DELETE or UPDATE whose propagating keys lead to a RESTRICT key still runs the pre-walk (`select * from child where fk = ?`, recursively) once per parent row before writing it, while its cascades run once per key at the end of the statement. On a schema with K propagating keys on a path to a RESTRICT key, a statement over R rows does about R × K child reads.

## Wanted

The same RESTRICT outcome, with child reads proportional to the number of keys and levels rather than rows: at the end of the statement, before the action flush, walk the propagation graph level by level over the collected parent keys — probe each RESTRICT key's child table with the batched `in (…)` probe, collect each propagating key's matching child rows in chunks, compute their projected keys (delete, or the new values for set null / cascade update), and recurse with those as the next level's parent keys. A hit raises the existing `FOREIGN KEY constraint failed: … violates RESTRICT from '<child>'` error and rolls the statement back.

## Things a plan must settle

- **Timing.** The per-row pre-walk runs before `vtab.update` because a backend that resolves child rows through the parent's current value (the rowid-chained backends named in docs/runtime-dml.md § Per-row post-write pipeline) cannot find them after the parent changed. A statement-end walk reads after every parent row changed but before any cascade, which is fine for key-based modules (memory, store, isolation) and is the same gap the batched RESTRICT probe already accepts; say so.
- **Lens-routed writes** keep their per-row path (logical RESTRICT pre-check), as the action batching does.
- **Whether the plan-time `NOT EXISTS` for direct RESTRICT keys** can also move to the statement end for tables that mix RESTRICT and propagating inbound keys, so `getBatchableRestrictFks` no longer refuses them.
- **Semantics** stay those of `fk-cascade-actions-batch-per-statement`: statement-level, never looser than the per-row pre-walk.
