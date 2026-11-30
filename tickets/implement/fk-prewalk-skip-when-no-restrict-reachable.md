description: Before deleting or updating each row, the engine searches the child tables for a "restrict" foreign key that could block the change, even when the schema has no such key anywhere along the chain of cascades. Skip that search whenever the schema shows nothing can block, which halves the cost of large cascading deletes without changing any result.
architecture: docs/runtime-dml.md#batched-restrict
files:
  - packages/quereus/src/runtime/foreign-key-actions.ts (`assertTransitiveRestrictsForParentMutation`: the per-row child read and recursion)
  - packages/quereus/src/schema/manager.ts (`getReferencingForeignKeys`, `reverseFkIndex`, `invalidateReverseFkIndex`: the memo lives and is reset beside this index)
  - packages/quereus/src/schema/fk-propagation.ts (new: the schema walk)
  - packages/quereus/test/performance-sentinels.spec.ts (`FK cascade bulk parent delete`: its hit-count assertion assumes the pre-walk runs)
  - docs/runtime-dml.md (§ Batched RESTRICT, § Per-row post-write pipeline — the "internal statement cache" paragraph)
----
# Skip the transitive RESTRICT pre-walk when no RESTRICT key is reachable

Arm 1 of the SiteCAD report (`quereus-cascade-actions-make-a-large-delete-quadratic`); independent of the batching tickets, and they reuse the walk built here.

## Background

`assertTransitiveRestrictsForParentMutation` (the *pre-walk*) runs before every parent row write on DELETE and UPDATE (from `processDeleteRow`, `processUpdateRow`, the upsert do-update arm in `runInsert`, and `processEvictions`), unless the statement's restrict checks are batched. For each inbound key whose action is `cascade` / `set null` / `set default` it runs `select * from child where fk = ?` and recurses into every child row found. Its only output is a RESTRICT error. When no `restrict` key exists anywhere along the propagation chain, every one of those reads is wasted: with six cascading keys a 4,000-row delete on the memory module ran 24,000 pre-walk reads (measured 2026-11-30: 48,000 internal statement runs in total, `_internalStatementCache.stats` hits + misses; 0.33–0.48 ms per row with `foreign_keys` on against 0.02–0.03 off).

`no action` parses to `restrict` (`ForeignKeyAction` is `setNull | setDefault | cascade | restrict`), so "restrict" below covers both.

## Design

**The propagation closure — a schema property.** New module `src/schema/fk-propagation.ts`:

```ts
type FkOp = 'delete' | 'update';
/** True when a RESTRICT inbound key is reachable from (table, op) through propagating actions. */
export function restrictReachable(sm: SchemaManager, schemaName: string, tableName: string, op: FkOp): boolean;
/** True when (target, 'update') or (target, 'delete') is reachable from (table, op) through ≥1 propagating action. */
export function propagationReaches(sm: SchemaManager, from: { schemaName: string; tableName: string }, op: FkOp, target: { schemaName: string; tableName: string }): boolean;
```

Both are a depth-first walk over `sm.getReferencingForeignKeys(...)`:

- for each inbound key of `(T, op)`, take `action = op === 'delete' ? fk.onDelete : fk.onUpdate`;
- `restrict` → a RESTRICT is reachable;
- `cascade` / `setNull` / `setDefault` → edge to `(childTable, childOp)` where `childOp = op === 'delete' && action === 'cascade' ? 'delete' : 'update'`;
- visited set over `(schema.table, op)`, so a cycle (self-referencing key, two tables referencing each other) terminates.

The walk is deliberately conservative: it ignores the UPDATE short-circuit (a RESTRICT that fires only when a referenced column changes) and treats `set default` as propagating although the per-row pre-walk stops there. Over-reporting costs only a pre-walk that would have run anyway; under-reporting would silently drop RESTRICT enforcement — the direction that must never happen.

**Memo.** `restrictReachable` is called per row (see below), so memoize its result on `SchemaManager` in a `Map<string, boolean>` keyed by `schema.table|op`, created and nulled exactly where `reverseFkIndex` is (`invalidateReverseFkIndex`), so it can never outlive the catalog it was computed from. Memoize only the root result of each top-level query — a node visited mid-cycle has an incomplete answer and must not be cached. `propagationReaches` is called once per statement (by the batching ticket); no memo needed, but sharing the walker is the point.

**Use it inside the pre-walk, at one site.** In `assertTransitiveRestrictsForParentMutation`, only when `lensRouted` is `false` (a lens-routed write adds the logical RESTRICT pre-check and divergent-key suppression, which the basis graph does not see):

- at entry, after the pragma and suppression checks: `if (!restrictReachable(sm, parent, operation)) return;`
- in step 2, before scanning children through a propagating key: skip that key when `!restrictReachable(sm, child, childOp)` — prunes the cascade-only branches of a graph that does have a RESTRICT on some other branch.

Putting the check inside the function covers all four callers (delete, update, upsert arm, evictions) at once; do not add checks at the call sites.

## Edge cases & interactions

- **Lens-routed writes** keep the full pre-walk (`lensRouted === true` skips the new checks). Inspection.
- **Self-referencing key** (`p.parent references p on delete cascade`, nothing else): `(p, delete)` revisits itself; the walk terminates and answers false; pre-walk skipped. Covered by the sentinel below.
- **RESTRICT only below a cascade** (`p → c` cascade, `c → g` restrict): reachable, pre-walk runs and still raises. Existing tests in `test/runtime/fk-restrict-runtime.spec.ts` (`fires transitively when CASCADE DELETE / UPDATE would propagate into a RESTRICT child`) must keep passing unchanged.
- **UPDATE through `set null`** where the child's nulled columns are themselves referenced by a RESTRICT grandchild: the walk follows `(child, 'update')` and finds it. Inspection of the edge rule.
- **Schema change between statements** (add a RESTRICT key to a grandchild, drop one): the memo is nulled with the reverse index on every FK-affecting catalog change. Verify by reading every `invalidateReverseFkIndex` call — it is the one reset point.
- **Cross-schema keys**: `getReferencingForeignKeys` is keyed on `schema.table`; key the memo and visited set the same way (lowercased).
- **`foreign_keys` off / trust-the-origin suppression**: the existing early returns stay first; the memo is never consulted.
- **Malformed inbound key** (column-count mismatch): `resolveReferencedColumnsForEnforcement` used to raise inside the pre-walk; when the pre-walk is skipped the same key's action raises it instead (`executeForeignKeyActions` calls the same resolver). The walk itself must not call the resolver.

## Tests

- No new behaviour test: this changes no result, and the existing transitive-RESTRICT tests pin the case where the pre-walk must still run.
- `test/performance-sentinels.spec.ts` → `FK cascade bulk parent delete` asserts `hitDelta > N`, which counted the pre-walk's reads. Rewrite its assertions for the new count: total internal executions (hits + misses) for 500 parents is about 500 (cascade only), not about 1,000. Keep the miss bound. The batching ticket rewrites this sentinel again.

## TODO

- Add `src/schema/fk-propagation.ts` with the walk; the memo and its reset on `SchemaManager` beside `reverseFkIndex`.
- Gate the pre-walk entry and per-key recursion on `restrictReachable` when not lens-routed.
- Update the sentinel; run `yarn workspace @quereus/quereus test` and `yarn workspace @quereus/quereus lint`.
- docs/runtime-dml.md: in § Batched RESTRICT, where it says a cascading inbound key forces the per-row pre-walk, add that the pre-walk is skipped when no RESTRICT key is reachable through the propagating keys, and how the memo is invalidated.
