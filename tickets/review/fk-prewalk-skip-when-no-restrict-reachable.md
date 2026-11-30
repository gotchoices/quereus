description: Before deleting or updating each row, the engine used to search the child tables for a "restrict" foreign key that could block the change, even when the schema had no such key anywhere along the chain of cascades. That search is now skipped whenever the schema shows nothing can block, halving the internal statements a large cascading delete runs without changing any result.
architecture: docs/runtime-dml.md#batched-restrict
files:
  - packages/quereus/src/schema/fk-propagation.ts (new: `restrictReachable`, `propagationReaches`, `propagatedOperation`, the shared walk `anyInboundKeyReachable`)
  - packages/quereus/src/schema/manager.ts (`restrictReachableMemo`, `_fkRestrictReachableMemo`, reset in `invalidateReverseFkIndex`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`assertTransitiveRestrictsForParentMutation`: entry gate and per-key gate)
  - packages/quereus/test/performance-sentinels.spec.ts (`FK cascade bulk parent delete`)
  - docs/runtime-dml.md (§ Batched RESTRICT bullet on cascading keys; § Per-row post-write pipeline, internal statement cache paragraph)
----
# Review: skip the transitive RESTRICT pre-walk when no RESTRICT key is reachable

Arm 1 of the SiteCAD report (`quereus-cascade-actions-make-a-large-delete-quadratic`). The batching ticket `fk-cascade-actions-batch-per-statement` reuses `propagationReaches` from the new module.

## What changed

**`schema/fk-propagation.ts` (new).** A catalog-only walk over the graph of `(table, op)` pairs, `op` being `delete` or `update`. Each inbound key of `(T, op)` is examined (`fk.onDelete` or `fk.onUpdate`); `restrict` (and `no action`, which parses to it) is a blocker, not an edge; `cascade` / `setNull` / `setDefault` is an edge to `(child, childOp)` where `childOp` is `delete` only for `on delete cascade` (`propagatedOperation`). Iterative depth-first search with a visited set on lowercased `schema.table|op`, so cycles terminate.
- `restrictReachable(sm, table, op)` — true when any reached node (root included) has a restrict inbound key. Memoized per root on `SchemaManager`.
- `propagationReaches(sm, from, op, target)` — true when an edge reaches `target` under either op. **Unused in this ticket**; built for the batching ticket (its UPDATE cycle rule). Takes any `{ schemaName, name }`, so a `TableSchema` passes directly (the ticket sketch had `tableName`; changed to match `TableSchema` and the batching ticket's `propagationReaches(sm, table, 'update', table)` call).
- Conservative by design: ignores the UPDATE unchanged-column short-circuit and follows `set default` although the per-row pre-walk stops there. Over-reporting only leaves a pre-walk running.

**Memo on `SchemaManager`.** `restrictReachableMemo: Map<string, boolean> | null`, nulled in `invalidateReverseFkIndex` alongside `reverseFkIndex` (one reset point: the table_added/modified/removed listener, addSchema, getOrCreateSchema, removeSchema, clearAll, importTable). Exposed to the module through `_fkRestrictReachableMemo()` (lazily creates the map). Only root answers are stored.

**Pre-walk gates** (`assertTransitiveRestrictsForParentMutation`), both only when `lensRouted === false`:
- at entry, after the suppression and pragma returns: `restrictReachable(parent, operation)` false → return before any read.
- in step 2, per propagating key, after the divergent-lens suppression check: `restrictReachable(child, childOp)` false → skip that key's child scan. `childOp` is now computed once per key by `propagatedOperation`; the per-row branch only computes the projected child row (the per-row `childOp` assignments were removed — same values).

Being inside the function, the gate covers all callers: `processDeleteRow`, `processUpdateRow`, the upsert do-update arm, `processEvictions`, and the materialized-view apply path (`database-materialized-views-apply.ts`).

## Validation

- `yarn workspace @quereus/quereus test`: 11,203 passing, 23 pending. `yarn workspace @quereus/quereus lint`: clean.
- Existing transitive tests in `test/runtime/fk-restrict-runtime.spec.ts` (`fires transitively when CASCADE DELETE / UPDATE would propagate into a RESTRICT child`, `transitive walker direct call surfaces deepest RESTRICT`) pass unchanged — they pin the case where the pre-walk must still run.
- Scratch checks run and then deleted (not committed): a RESTRICT grandchild created after a cascade delete already ran (memo was `false`) still blocks the next delete, and dropping it lets the delete through; a self-referencing `on delete cascade` tree deletes its subtree and terminates; an update through `on update set null` into a `restrict` grandchild still raises. Note that on the memory module the first and third would raise even without the pre-walk (the cascade's own nested DML runs its own checks), so they confirm no regression rather than prove the memo reset; the reset is by inspection of `invalidateReverseFkIndex`.

## Tests

- `test/performance-sentinels.spec.ts` → `FK cascade bulk parent delete`: replaced `hitDelta > N` (which counted the pre-walk's reads) with `hits + misses` in `[N, N + 10)`. Measured: 500 executions (499 hits, 1 miss) for 500 parents; it was about 1,000 before. This pins the skip: reintroducing the pre-walk read doubles the count. Miss bound (`< 10`) kept.
- No new behaviour test: the change produces no new result.

## For the reviewer

- Soundness argument to check: the pre-walk only recurses along edges the schema walk also follows, and its visited set (table only) prunes more than the walk's (table + op), so the walk's reachable set is a superset of what the pre-walk visits. If the walk finds no restrict, step 1 (`assertNoRestrictedChildrenForParentMutation`, which probes only restrict keys) finds none at any level.
- Malformed inbound key (column-count mismatch on a propagating key): no longer raised inside the skipped pre-walk; `executeForeignKeyActions` raises the same error through `resolveReferencedColumnsForEnforcement` after the parent write, still inside the statement. The walk never calls the resolver.
- The entry gate runs on every recursive call too (memo hit plus a key string build per row); redundant after the per-key gate but cheap compared to the SQL it guards.
- Lens-routed writes are untouched (full pre-walk). A logical-FK-aware version of the walk would be needed to extend the skip to them; not attempted.
