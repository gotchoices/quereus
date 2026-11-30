description: Before deleting or updating each row, the engine used to search the child tables for a "restrict" foreign key that could block the change, even when the schema had no such key anywhere along the chain of cascades. That search is now skipped whenever the schema shows nothing can block, halving the internal statements a large cascading delete runs without changing any result.
architecture: docs/runtime-dml.md#batched-restrict
files:
  - packages/quereus/src/schema/fk-propagation.ts (new: `restrictReachable`, `propagationReaches`, `propagatedOperation`, the shared walk `anyInboundKeyReachable`)
  - packages/quereus/src/schema/manager.ts (`restrictReachableMemo`, `_fkRestrictReachableMemo`, reset in `invalidateReverseFkIndex`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`assertTransitiveRestrictsForParentMutation`: entry gate and per-key gate)
  - packages/quereus/test/performance-sentinels.spec.ts (`FK cascade bulk parent delete`)
  - packages/quereus/test/runtime/fk-restrict-runtime.spec.ts (memo-reset test, added in review)
  - docs/runtime-dml.md, docs/schema.md
----
# Skip the transitive RESTRICT pre-walk when no RESTRICT key is reachable

Arm 1 of the SiteCAD report (`quereus-cascade-actions-make-a-large-delete-quadratic`). The batching ticket `fk-cascade-actions-batch-per-statement` (in `implement/`) reuses `propagationReaches` from the new module.

## What landed

- **`schema/fk-propagation.ts`** — a schema-only walk over `(table, operation)` pairs. A `restrict` inbound key is a blocker; `cascade` / `set null` / `set default` is an edge to the child, as a delete for `on delete cascade` and an update otherwise (`propagatedOperation`). `restrictReachable(sm, table, op)` answers whether any reached node (the root included) has a restrict inbound key, memoized per root. `propagationReaches` answers whether a target table is reachable; it is unused here and exists for the batching ticket's UPDATE cycle rule. The walk deliberately over-reports: it ignores the UPDATE unchanged-column short-circuit and follows `set default`.
- **Memo on `SchemaManager`** — `restrictReachableMemo`, cleared in `invalidateReverseFkIndex` together with the reverse FK index.
- **Pre-walk gates** in `assertTransitiveRestrictsForParentMutation`, basis-direct writes only (`lensRouted === false`): return at entry when nothing is reachable; skip each propagating key whose child branch reaches no restrict.
- Sentinel `FK cascade bulk parent delete` now pins the execution count: 500 for 500 parents, down from about 1,000.

## Review findings

Read the implement diff (`ticket(implement): fk-prewalk-skip-when-no-restrict-reachable`) first, then the surrounding enforcement code.

**Soundness (checked, holds).** The pre-walk recurses only along `cascade` / `set null` / `set default` keys to `(child, propagatedOperation(...))`, the same edges the schema walk follows. Its visited set is table-only and on the current recursion path, which prunes more than the walk's `(table, op)` set, so everything the pre-walk visits is something the walk reaches. Step 1 (`assertNoRestrictedChildrenForParentMutation`) probes only `restrict` keys, and the walk checks every reached node's inbound keys including the root's, so a `false` answer means step 1 would find nothing at any level. `ForeignKeyAction` has exactly four values (`setNull | setDefault | cascade | restrict`), so no action (such as a separate `noAction`) can slip past the blocker test. Lens-routed writes keep the full pre-walk, which is correct because the logical RESTRICT pre-check and divergent-key suppression are invisible to the basis graph.

**Malformed key (checked, holds).** A column-count mismatch on a propagating key is no longer raised by the skipped pre-walk. `executeForeignKeyActions` raises the same error from `resolveReferencedColumnsForEnforcement` for every non-restrict key it is about to apply (`runtime/foreign-key-actions.ts`, inside the statement), so the write still fails and is rolled back.

**Memo lifetime (checked; test added).** The memo has the same reset point as the reverse FK index, which `docs/schema.md` documents as covering every catalog change that can add, drop or retarget a key (table events, ATTACH/DETACH paths, `importTable`). No code mutates `fk.onDelete` / `fk.onUpdate` in place (grepped). The implementer confirmed the reset only by reading the code, since on the memory module the nested cascade statement's own checks raise anyway. Added `transitive walker sees a RESTRICT added after it memoized "none reachable"` in `test/runtime/fk-restrict-runtime.spec.ts`: it calls the walker directly (so nothing else can enforce), memoizes `false`, adds a RESTRICT grandchild by DDL, and expects a throw. Verified it fails with the reset line commented out and passes with it restored. This pins the one property whose failure would silently drop enforcement.

**Docs.** `docs/runtime-dml.md` was updated by the implementer and is accurate. `docs/schema.md`'s reverse-FK-index section did not mention that its reset also clears the new memo; added one sentence saying so, with a link to the Batched RESTRICT section.

**Tests.** The sentinel change pins the skip, so it is kept. Its `[N, N + 10)` execution bound will move when `fk-cascade-actions-batch-per-statement` batches the cascade statement itself; that ticket's implementer will see it fail and must re-pin it. This is expected, so no tripwire was added. No implementer tests were cut (none restate the implementation).

**Code quality.** The new module is about 100 lines, made of small single-purpose functions with comments that explain why. `propagationReaches` is unused for now but has a named consumer already in `implement/`, so it was kept. Per-row cost of the entry gate on recursive calls (a memo lookup plus building a key string) is negligible next to the SQL it guards, as the handoff says; no change made.

**Tripwires / tickets filed.** None. Extending the skip to lens-routed writes would need a walk that understands logical foreign keys; the handoff mentions it and nothing currently asks for it, so it was not filed.

**Validation.** `yarn workspace @quereus/quereus test`: 11,204 passing, 23 pending. `yarn workspace @quereus/quereus lint`: clean.
